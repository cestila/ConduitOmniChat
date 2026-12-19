package rpc

import (
	"context"
	"sync"
	"testing"

	"github.com/cestila/ConduitOmniChat/core/pkg/domain"
	"github.com/cestila/ConduitOmniChat/core/pkg/eventbus"
	"github.com/cestila/ConduitOmniChat/core/pkg/identity"
	"github.com/cestila/ConduitOmniChat/core/pkg/pluginmgr"
	"github.com/cestila/ConduitOmniChat/core/pkg/storage"
	conduitv1 "github.com/cestila/ConduitOmniChat/sdk/conduitv1"
	"github.com/stretchr/testify/require"
	"google.golang.org/grpc"
)

type mockPluginOrgClient struct {
	conduitv1.PluginServiceClient
	mu        sync.Mutex
	stateReq  *conduitv1.PluginConversationStateRequest
	deleteReq *conduitv1.PluginDeleteConversationRequest
	folderReq *conduitv1.PluginUpdateFolderRequest
}

func (m *mockPluginOrgClient) UpdateConversationState(ctx context.Context, req *conduitv1.PluginConversationStateRequest, opts ...grpc.CallOption) (*conduitv1.PluginConversationStateResponse, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.stateReq = req
	return &conduitv1.PluginConversationStateResponse{Success: true}, nil
}

func (m *mockPluginOrgClient) DeleteConversation(ctx context.Context, req *conduitv1.PluginDeleteConversationRequest, opts ...grpc.CallOption) (*conduitv1.PluginDeleteConversationResponse, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.deleteReq = req
	return &conduitv1.PluginDeleteConversationResponse{Success: true}, nil
}

func (m *mockPluginOrgClient) ListFolders(ctx context.Context, req *conduitv1.PluginFolderListRequest, opts ...grpc.CallOption) (*conduitv1.PluginFolderListResponse, error) {
	return &conduitv1.PluginFolderListResponse{Folders: []*conduitv1.Folder{
		{RemoteId: "2", Title: "Trabajo", Position: 1, FilterJson: `{"include":["123"]}`},
	}}, nil
}

func (m *mockPluginOrgClient) UpdateFolder(ctx context.Context, req *conduitv1.PluginUpdateFolderRequest, opts ...grpc.CallOption) (*conduitv1.PluginUpdateFolderResponse, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.folderReq = req
	return &conduitv1.PluginUpdateFolderResponse{Success: true}, nil
}

func newOrgTestServer(t *testing.T) (*Server, *storage.DB, *mockPluginOrgClient) {
	t.Helper()
	db, err := storage.NewDB(":memory:")
	require.NoError(t, err)
	t.Cleanup(func() { _ = db.Close() })
	bus := eventbus.NewBus()
	t.Cleanup(bus.Close)

	ctx := context.Background()
	require.NoError(t, db.SaveChannel(ctx, &domain.ContactChannel{
		ID: "ch-org", Provider: domain.ProviderTelegram, AccountID: "acc-org", RemoteID: "777", IsPreferred: true,
	}))
	require.NoError(t, db.EnsureConversation(ctx, &domain.Conversation{ID: "conv-org", Title: "Chat Org"}))
	require.NoError(t, db.SetConversationActiveChannel(ctx, "conv-org", "ch-org"))
	require.NoError(t, db.SaveAccount(ctx, &conduitv1.ProtoAccount{Id: "acc-org", Provider: conduitv1.Provider_PROVIDER_TELEGRAM, Label: "TG"}))

	mgr := pluginmgr.NewManager()
	mockPlugin := &mockPluginOrgClient{}
	mgr.RegisterInstance("telegram", &pluginmgr.Instance{Name: "telegram", RPC: mockPlugin})
	return NewServer(db, bus, identity.NewGraph(db), mgr), db, mockPlugin
}

func TestUpdateConversationStateRPCDispatchesToPlugin(t *testing.T) {
	srv, _, mockPlugin := newOrgTestServer(t)
	ctx := context.Background()

	res, err := srv.UpdateConversationState(ctx, &conduitv1.UpdateConversationStateRequest{
		ConversationId: "conv-org", Archived: true, SetArchived: true, MutedUntilUnix: -1, SetMuted: true,
	})
	require.NoError(t, err)
	require.True(t, res.Success)
	require.NotNil(t, res.Conversation)
	require.True(t, res.Conversation.Archived)
	require.Equal(t, int64(-1), res.Conversation.MutedUntilUnix)
	require.NotNil(t, mockPlugin.stateReq)
	require.Equal(t, "777", mockPlugin.stateReq.RemoteChatId)
	require.Equal(t, "acc-org", mockPlugin.stateReq.AccountId)
	require.True(t, mockPlugin.stateReq.SetArchived)
	require.True(t, mockPlugin.stateReq.Archived)
	require.Equal(t, int64(-1), mockPlugin.stateReq.MutedUntilUnix)

	_, err = srv.UpdateConversationState(ctx, &conduitv1.UpdateConversationStateRequest{})
	require.Error(t, err)
	_, err = srv.UpdateConversationState(ctx, &conduitv1.UpdateConversationStateRequest{ConversationId: "no-existe", SetPinned: true})
	require.Error(t, err)
}

func TestDeleteAndClearConversationRPCsDispatchToPlugin(t *testing.T) {
	srv, db, mockPlugin := newOrgTestServer(t)
	ctx := context.Background()

	_, err := srv.ClearConversation(ctx, &conduitv1.ClearConversationRequest{ConversationId: "conv-org"})
	require.NoError(t, err)
	require.NotNil(t, mockPlugin.deleteReq)
	require.True(t, mockPlugin.deleteReq.ClearOnly)
	require.Equal(t, "777", mockPlugin.deleteReq.RemoteChatId)

	_, err = srv.DeleteConversation(ctx, &conduitv1.DeleteConversationRequest{ConversationId: "conv-org"})
	require.NoError(t, err)
	require.NotNil(t, mockPlugin.deleteReq)
	require.False(t, mockPlugin.deleteReq.ClearOnly)
	_, err = db.GetConversationByID(ctx, "conv-org")
	require.Error(t, err, "la conversación debía quedar eliminada")
}

func TestFoldersRPCsSyncWithPluginAndPersist(t *testing.T) {
	srv, db, mockPlugin := newOrgTestServer(t)
	ctx := context.Background()

	list, err := srv.ListFolders(ctx, &conduitv1.ListFoldersRequest{AccountId: "acc-org"})
	require.NoError(t, err)
	require.Len(t, list.Folders, 1)
	require.Equal(t, "Trabajo", list.Folders[0].Title)
	require.Equal(t, "telegram", list.Folders[0].Provider)
	require.Equal(t, "acc-org", list.Folders[0].AccountId)
	require.NotEmpty(t, list.Folders[0].Id)

	// Un segundo listado reutiliza el mismo id local para la misma carpeta remota.
	again, err := srv.ListFolders(ctx, &conduitv1.ListFoldersRequest{AccountId: "acc-org"})
	require.NoError(t, err)
	require.Equal(t, list.Folders[0].Id, again.Folders[0].Id)

	upd, err := srv.UpdateFolder(ctx, &conduitv1.UpdateFolderRequest{Folder: &conduitv1.Folder{
		Id: list.Folders[0].Id, Provider: "telegram", AccountId: "acc-org", RemoteId: "2", Title: "Trabajo 2", Position: 3,
	}})
	require.NoError(t, err)
	require.True(t, upd.Success)
	require.NotNil(t, mockPlugin.folderReq)
	require.False(t, mockPlugin.folderReq.Delete)
	require.Equal(t, "Trabajo 2", upd.Folder.Title)

	del, err := srv.DeleteFolder(ctx, &conduitv1.DeleteFolderRequest{Id: list.Folders[0].Id})
	require.NoError(t, err)
	require.True(t, del.Success)
	require.NotNil(t, mockPlugin.folderReq)
	require.True(t, mockPlugin.folderReq.Delete)

	empty, err := db.ListFolders(ctx, "acc-org")
	require.NoError(t, err)
	require.Len(t, empty, 0)
}
