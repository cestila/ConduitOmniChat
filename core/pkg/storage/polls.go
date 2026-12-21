package storage

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
	"github.com/cestila/ConduitOmniChat/sdk/conduitv1"
)

// PollVoterRow es un votante de una opción de encuesta.
type PollVoterRow struct {
	UserID      string
	DisplayName string
	VotedAtUnix int64
}

// EnsurePollTables crea las tablas normalizadas de encuestas y migra las
// encuestas legacy que vivían en messages.metadata como JSON.
func (d *DB) EnsurePollTables() error {
	query := `
	CREATE TABLE IF NOT EXISTS polls (
		message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
		poll_id TEXT NOT NULL DEFAULT '',
		question TEXT NOT NULL,
		selectable_count INTEGER NOT NULL DEFAULT 1,
		is_closed INTEGER NOT NULL DEFAULT 0,
		is_quiz INTEGER NOT NULL DEFAULT 0,
		is_anonymous INTEGER NOT NULL DEFAULT 0,
		allow_multiple INTEGER NOT NULL DEFAULT 0,
		allow_retract INTEGER NOT NULL DEFAULT 0,
		hide_results_until_close INTEGER NOT NULL DEFAULT 0,
		shuffle_options INTEGER NOT NULL DEFAULT 0,
		correct_option_ids TEXT NOT NULL DEFAULT '[]',
		explanation TEXT NOT NULL DEFAULT '',
		close_at_unix INTEGER NOT NULL DEFAULT 0,
		creator_is_me INTEGER NOT NULL DEFAULT 0,
		total_votes INTEGER NOT NULL DEFAULT 0,
		updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
	);
	CREATE TABLE IF NOT EXISTS poll_options (
		message_id TEXT NOT NULL REFERENCES polls(message_id) ON DELETE CASCADE,
		option_id TEXT NOT NULL,
		position INTEGER NOT NULL DEFAULT 0,
		text TEXT NOT NULL,
		vote_count INTEGER NOT NULL DEFAULT 0,
		raw_id BLOB,
		media_ref TEXT NOT NULL DEFAULT '',
		PRIMARY KEY (message_id, option_id)
	);
	CREATE TABLE IF NOT EXISTS poll_votes (
		message_id TEXT NOT NULL REFERENCES polls(message_id) ON DELETE CASCADE,
		option_id TEXT NOT NULL,
		voter_id TEXT NOT NULL,
		voter_name TEXT NOT NULL DEFAULT '',
		voted_at DATETIME DEFAULT CURRENT_TIMESTAMP,
		PRIMARY KEY (message_id, option_id, voter_id)
	);
	CREATE INDEX IF NOT EXISTS idx_poll_votes_message ON poll_votes(message_id);
	`
	if _, err := d.conn.Exec(query); err != nil {
		return err
	}
	return d.migrateLegacyPolls()
}

// legacyPoll es el JSON que guardaba messages.metadata para encuestas.
type legacyPoll struct {
	Question        string              `json:"question"`
	Options         []domain.PollOption `json:"options"`
	SelectableCount int                 `json:"selectable_count"`
	IsClosed        bool                `json:"is_closed"`
	TotalVotes      int                 `json:"total_votes"`
	IsQuiz          bool                `json:"is_quiz"`
}

// migrateLegacyPolls copia a las tablas normalizadas las encuestas que sólo
// existen en messages.metadata. Es idempotente: ignora mensajes ya migrados.
func (d *DB) migrateLegacyPolls() error {
	rows, err := d.conn.Query(`
		SELECT m.id, m.metadata FROM messages m
		WHERE m.metadata IS NOT NULL AND m.metadata != ''
		  AND m.metadata LIKE '%"question"%'
		  AND NOT EXISTS (SELECT 1 FROM polls p WHERE p.message_id = m.id)
	`)
	if err != nil {
		return err
	}
	type pending struct{ id, meta string }
	var list []pending
	for rows.Next() {
		var id, meta string
		if err := rows.Scan(&id, &meta); err != nil {
			rows.Close()
			return err
		}
		list = append(list, pending{id, meta})
	}
	rows.Close()
	for _, p := range list {
		var lp legacyPoll
		if err := json.Unmarshal([]byte(p.meta), &lp); err != nil || lp.Question == "" || len(lp.Options) == 0 {
			continue
		}
		poll := &domain.Poll{
			Question:        lp.Question,
			Options:         lp.Options,
			SelectableCount: lp.SelectableCount,
			IsClosed:        lp.IsClosed,
			TotalVotes:      lp.TotalVotes,
			IsQuiz:          lp.IsQuiz,
		}
		if poll.SelectableCount <= 0 {
			poll.SelectableCount = 1
		}
		if err := d.UpsertPollSnapshot(context.Background(), p.id, "", false, poll); err != nil {
			fmt.Printf("[storage] advertencia migrando encuesta de %s: %v\n", p.id, err)
		}
	}
	return nil
}

// UpsertPollSnapshot reemplaza la encuesta completa de un mensaje (opciones,
// votos y metadatos) en una sola transacción. Es lo que llega del proveedor o
// de la creación local: nunca toca messages.metadata, donde viven pins, edits y
// botones.
func (d *DB) UpsertPollSnapshot(ctx context.Context, messageID, pollID string, creatorIsMe bool, p *domain.Poll) error {
	if p == nil {
		return errors.New("encuesta nil")
	}
	messageID = strings.TrimSpace(messageID)
	if messageID == "" {
		return errors.New("message_id obligatorio")
	}
	correctJSON, _ := json.Marshal(nonNilStrings(p.CorrectOptionIDs))
	tx, err := d.conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	// total_votes se recalcula desde las opciones; el de la encuesta es respaldo.
	_, err = tx.ExecContext(ctx, `
		INSERT INTO polls (message_id, poll_id, question, selectable_count, is_closed, is_quiz,
			is_anonymous, allow_multiple, allow_retract, hide_results_until_close, shuffle_options,
			correct_option_ids, explanation, close_at_unix, creator_is_me, total_votes, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
		ON CONFLICT(message_id) DO UPDATE SET
			poll_id = CASE WHEN excluded.poll_id != '' THEN excluded.poll_id ELSE polls.poll_id END,
			question = CASE WHEN excluded.question != '' THEN excluded.question ELSE polls.question END,
			selectable_count = CASE WHEN excluded.selectable_count > 0 THEN excluded.selectable_count ELSE polls.selectable_count END,
			is_closed = MAX(polls.is_closed, excluded.is_closed),
			is_quiz = MAX(polls.is_quiz, excluded.is_quiz),
			is_anonymous = MAX(polls.is_anonymous, excluded.is_anonymous),
			allow_multiple = MAX(polls.allow_multiple, excluded.allow_multiple),
			allow_retract = MAX(polls.allow_retract, excluded.allow_retract),
			hide_results_until_close = MAX(polls.hide_results_until_close, excluded.hide_results_until_close),
			shuffle_options = MAX(polls.shuffle_options, excluded.shuffle_options),
			correct_option_ids = CASE WHEN excluded.correct_option_ids != '[]' AND excluded.correct_option_ids != '' THEN excluded.correct_option_ids ELSE polls.correct_option_ids END,
			explanation = CASE WHEN excluded.explanation != '' THEN excluded.explanation ELSE polls.explanation END,
			close_at_unix = CASE WHEN excluded.close_at_unix > 0 THEN excluded.close_at_unix ELSE polls.close_at_unix END,
			creator_is_me = MAX(polls.creator_is_me, excluded.creator_is_me),
			total_votes = excluded.total_votes,
			updated_at = CURRENT_TIMESTAMP;`,
		messageID, pollID, p.Question, p.SelectableCount, boolInt(p.IsClosed), boolInt(p.IsQuiz),
		boolInt(p.IsAnonymous), boolInt(p.AllowMultiple), boolInt(p.AllowRetract),
		boolInt(p.HideResultsUntilClose), boolInt(p.ShuffleOptions), string(correctJSON),
		p.Explanation, p.CloseAtUnix, boolInt(creatorIsMe || p.CreatorIsMe), p.TotalVotes)
	if err != nil {
		return err
	}

	if len(p.Options) == 0 {
		return tx.Commit()
	}

	existingRawIDs := map[string][]byte{}
	rawRows, err := tx.QueryContext(ctx, `SELECT option_id, raw_id FROM poll_options WHERE message_id = ?`, messageID)
	if err != nil {
		return err
	}
	for rawRows.Next() {
		var optID string
		var rawID []byte
		if err := rawRows.Scan(&optID, &rawID); err != nil {
			rawRows.Close()
			return err
		}
		if len(rawID) > 0 {
			existingRawIDs[optID] = rawID
		}
	}
	if err := rawRows.Err(); err != nil {
		rawRows.Close()
		return err
	}
	rawRows.Close()

	if _, err := tx.ExecContext(ctx, `DELETE FROM poll_options WHERE message_id = ?`, messageID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM poll_votes WHERE message_id = ?`, messageID); err != nil {
		return err
	}
	sumVotes := 0
	for i, opt := range p.Options {
		optID := optionKey(opt, i)
		rawID := opt.RawID
		if len(rawID) == 0 {
			rawID = existingRawIDs[optID]
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO poll_options (message_id, option_id, position, text, vote_count, raw_id, media_ref)
			VALUES (?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(message_id, option_id) DO UPDATE SET
				position=excluded.position, text=excluded.text, vote_count=excluded.vote_count,
				raw_id=excluded.raw_id, media_ref=excluded.media_ref;`,
			messageID, optID, i, opt.Text, opt.VoteCount, nullableBytes(rawID), opt.MediaRef); err != nil {
			return err
		}
		sumVotes += opt.VoteCount
		seen := map[string]bool{}
		for _, voter := range opt.Voters {
			voter = strings.TrimSpace(voter)
			if voter == "" || seen[voter] {
				continue
			}
			seen[voter] = true
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO poll_votes (message_id, option_id, voter_id, voter_name) VALUES (?, ?, ?, ?)
				ON CONFLICT(message_id, option_id, voter_id) DO NOTHING;`, messageID, optID, voter, voter); err != nil {
				return err
			}
		}
		if opt.Chosen && !seen["me"] {
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO poll_votes (message_id, option_id, voter_id, voter_name) VALUES (?, ?, 'me', 'me')
				ON CONFLICT(message_id, option_id, voter_id) DO NOTHING;`, messageID, optID); err != nil {
				return err
			}
		}
	}
	total := sumVotes
	if total == 0 {
		total = p.TotalVotes
	}
	if _, err := tx.ExecContext(ctx, `UPDATE polls SET total_votes = ? WHERE message_id = ?`, total, messageID); err != nil {
		return err
	}
	return tx.Commit()
}

// AddPollVote registra un voto si no existía y suma al contador de la opción.
func (d *DB) AddPollVote(ctx context.Context, messageID, optionID, voterID, voterName string) error {
	if strings.TrimSpace(messageID) == "" || strings.TrimSpace(optionID) == "" || strings.TrimSpace(voterID) == "" {
		return errors.New("message_id, option_id y voter_id son obligatorios")
	}
	if voterName == "" {
		voterName = voterID
	}
	tx, err := d.conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	res, err := tx.ExecContext(ctx, `
		INSERT INTO poll_votes (message_id, option_id, voter_id, voter_name) VALUES (?, ?, ?, ?)
		ON CONFLICT(message_id, option_id, voter_id) DO NOTHING;`,
		messageID, optionID, voterID, voterName)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n > 0 {
		if _, err := tx.ExecContext(ctx, `
			UPDATE poll_options SET vote_count = vote_count + 1
			WHERE message_id = ? AND option_id = ?;`, messageID, optionID); err != nil {
			return err
		}
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE polls SET total_votes = (SELECT coalesce(sum(vote_count), 0) FROM poll_options WHERE message_id = ?),
			updated_at = CURRENT_TIMESTAMP WHERE message_id = ?;`, messageID, messageID); err != nil {
		return err
	}
	return tx.Commit()
}

// RemovePollVote quita un voto puntual y descuenta del contador si existía.
func (d *DB) RemovePollVote(ctx context.Context, messageID, optionID, voterID string) error {
	tx, err := d.conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	res, err := tx.ExecContext(ctx, `
		DELETE FROM poll_votes WHERE message_id = ? AND option_id = ? AND voter_id = ?;`,
		messageID, optionID, voterID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n > 0 {
		if _, err := tx.ExecContext(ctx, `
			UPDATE poll_options SET vote_count = MAX(vote_count - 1, 0)
			WHERE message_id = ? AND option_id = ?;`, messageID, optionID); err != nil {
			return err
		}
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE polls SET total_votes = (SELECT coalesce(sum(vote_count), 0) FROM poll_options WHERE message_id = ?),
			updated_at = CURRENT_TIMESTAMP WHERE message_id = ?;`, messageID, messageID); err != nil {
		return err
	}
	return tx.Commit()
}

// ClearVotesForVoter quita todos los votos de un votante en la encuesta.
func (d *DB) ClearVotesForVoter(ctx context.Context, messageID, voterID string) error {
	tx, err := d.conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	rows, err := tx.QueryContext(ctx, `
		SELECT option_id FROM poll_votes WHERE message_id = ? AND voter_id = ?;`, messageID, voterID)
	if err != nil {
		return err
	}
	var options []string
	for rows.Next() {
		var opt string
		if err := rows.Scan(&opt); err == nil {
			options = append(options, opt)
		}
	}
	rows.Close()
	for _, opt := range options {
		if _, err := tx.ExecContext(ctx, `
			UPDATE poll_options SET vote_count = MAX(vote_count - 1, 0)
			WHERE message_id = ? AND option_id = ?;`, messageID, opt); err != nil {
			return err
		}
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM poll_votes WHERE message_id = ? AND voter_id = ?;`, messageID, voterID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE polls SET total_votes = (SELECT coalesce(sum(vote_count), 0) FROM poll_options WHERE message_id = ?),
			updated_at = CURRENT_TIMESTAMP WHERE message_id = ?;`, messageID, messageID); err != nil {
		return err
	}
	return tx.Commit()
}

// SetPollClosed marca o desmarca una encuesta como cerrada.
func (d *DB) SetPollClosed(ctx context.Context, messageID string, closed bool) error {
	res, err := d.conn.ExecContext(ctx, `
		UPDATE polls SET is_closed = ?, updated_at = CURRENT_TIMESTAMP WHERE message_id = ?;`,
		boolInt(closed), messageID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

// GetPoll devuelve la encuesta normalizada de un mensaje, o nil si no existe.
func (d *DB) GetPoll(ctx context.Context, messageID string) (*domain.Poll, error) {
	polls, err := d.GetPollsByMessageIDs(ctx, []string{messageID})
	if err != nil {
		return nil, err
	}
	protoPoll := polls[messageID]
	if protoPoll == nil {
		return nil, nil
	}
	return PollProtoToDomain(protoPoll), nil
}

// GetPollsByMessageIDs carga las encuestas normalizadas de varios mensajes.
func (d *DB) GetPollsByMessageIDs(ctx context.Context, ids []string) (map[string]*conduitv1.ProtoPoll, error) {
	out := map[string]*conduitv1.ProtoPoll{}
	if len(ids) == 0 {
		return out, nil
	}
	placeholders := make([]string, len(ids))
	args := make([]any, len(ids))
	for i, id := range ids {
		placeholders[i] = "?"
		args[i] = id
	}
	in := strings.Join(placeholders, ",")
	rows, err := d.conn.QueryContext(ctx, fmt.Sprintf(`
		SELECT message_id, poll_id, question, selectable_count, is_closed, is_quiz, is_anonymous,
		       allow_multiple, allow_retract, hide_results_until_close, shuffle_options,
		       correct_option_ids, explanation, close_at_unix, creator_is_me, total_votes
		FROM polls WHERE message_id IN (%s);`, in), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var msgID, pollID, question, correctJSON, explanation string
		var sel, isClosed, isQuiz, isAnon, allowMult, allowRetract, hideRes, shuffle, creatorMe, total int
		var closeAt int64
		if err := rows.Scan(&msgID, &pollID, &question, &sel, &isClosed, &isQuiz, &isAnon,
			&allowMult, &allowRetract, &hideRes, &shuffle, &correctJSON, &explanation,
			&closeAt, &creatorMe, &total); err != nil {
			return nil, err
		}
		var correct []string
		_ = json.Unmarshal([]byte(correctJSON), &correct)
		out[msgID] = &conduitv1.ProtoPoll{
			PollId:                pollID,
			Question:              question,
			SelectableCount:       int32(sel),
			IsClosed:              isClosed != 0,
			IsQuiz:                isQuiz != 0,
			IsAnonymous:           isAnon != 0,
			AllowMultiple:         allowMult != 0,
			AllowRetract:          allowRetract != 0,
			HideResultsUntilClose: hideRes != 0,
			ShuffleOptions:        shuffle != 0,
			CorrectOptionIds:      correct,
			Explanation:           explanation,
			CloseAtUnix:           closeAt,
			CreatorIsMe:           creatorMe != 0,
			TotalVotes:            int32(total),
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(out) == 0 {
		return out, nil
	}

	optRows, err := d.conn.QueryContext(ctx, fmt.Sprintf(`
		SELECT o.message_id, o.option_id, o.position, o.text, o.vote_count, o.raw_id, o.media_ref,
		       coalesce(v.voter_name, ''), coalesce(v.voter_id, '')
		FROM poll_options o
		LEFT JOIN poll_votes v ON v.message_id = o.message_id AND v.option_id = o.option_id
		WHERE o.message_id IN (%s)
		ORDER BY o.message_id, o.position;`, in), args...)
	if err != nil {
		return nil, err
	}
	defer optRows.Close()
	seenOpt := map[string]bool{}
	for optRows.Next() {
		var msgID, optID, text, mediaRef, voterName, voterID string
		var pos, voteCount int
		var rawID []byte
		if err := optRows.Scan(&msgID, &optID, &pos, &text, &voteCount, &rawID, &mediaRef, &voterName, &voterID); err != nil {
			return nil, err
		}
		poll := out[msgID]
		if poll == nil {
			continue
		}
		key := msgID + "\x00" + optID
		if !seenOpt[key] {
			seenOpt[key] = true
			poll.Options = append(poll.Options, &conduitv1.ProtoPollOption{
				Id: optID, Text: text, VoteCount: int32(voteCount), RawId: rawID, MediaRef: mediaRef,
			})
		}
		if voterID == "" {
			continue
		}
		for _, opt := range poll.Options {
			if opt.Id != optID {
				continue
			}
			if voterName != "" {
				opt.Voters = append(opt.Voters, voterName)
			}
			if voterID == "me" {
				opt.Chosen = true
			}
			break
		}
	}
	return out, optRows.Err()
}

// GetPollVoters lista los votantes de una encuesta (opcionalmente de una opción).
func (d *DB) GetPollVoters(ctx context.Context, messageID, optionID string, limit, offset int) ([]PollVoterRow, bool, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	if offset < 0 {
		offset = 0
	}
	query := `
		SELECT voter_id, voter_name, CAST(strftime('%s', voted_at) AS INTEGER)
		FROM poll_votes WHERE message_id = ?`
	args := []any{messageID}
	if strings.TrimSpace(optionID) != "" {
		query += ` AND option_id = ?`
		args = append(args, optionID)
	}
	query += ` ORDER BY voter_name ASC, voter_id ASC LIMIT ? OFFSET ?;`
	args = append(args, limit+1, offset)
	rows, err := d.conn.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, false, err
	}
	defer rows.Close()
	var voters []PollVoterRow
	for rows.Next() {
		var v PollVoterRow
		var votedAt sql.NullInt64
		if err := rows.Scan(&v.UserID, &v.DisplayName, &votedAt); err != nil {
			return nil, false, err
		}
		v.VotedAtUnix = votedAt.Int64
		voters = append(voters, v)
	}
	hasMore := len(voters) > limit
	if hasMore {
		voters = voters[:limit]
	}
	return voters, hasMore, rows.Err()
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func optionKey(opt domain.PollOption, index int) string {
	if strings.TrimSpace(opt.ID) != "" {
		return opt.ID
	}
	return fmt.Sprintf("%d", index)
}

func nullableBytes(b []byte) any {
	if len(b) == 0 {
		return nil
	}
	return b
}

func nonNilStrings(v []string) []string {
	if v == nil {
		return []string{}
	}
	return v
}
