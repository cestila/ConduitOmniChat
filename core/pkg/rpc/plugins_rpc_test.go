package rpc

import (
	"context"
	"errors"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/cestila/ConduitOmniChat/core/pkg/plugininstall"
	"github.com/cestila/ConduitOmniChat/core/pkg/pluginmgr"
	conduitv1 "github.com/cestila/ConduitOmniChat/sdk/conduitv1"
)

func listPluginsByID(t *testing.T, srv *Server) map[string]*conduitv1.ProtoPluginInfo {
	t.Helper()
	resp, err := srv.ListPlugins(context.Background(), &conduitv1.ListPluginsRequest{})
	if err != nil {
		t.Fatalf("ListPlugins falló: %v", err)
	}
	out := map[string]*conduitv1.ProtoPluginInfo{}
	for _, p := range resp.Plugins {
		out[p.Id] = p
	}
	return out
}

func TestListPluginsDiscoveredAndCatalog(t *testing.T) {
	srv, db := newMediaTestServer(t)
	mgr := pluginmgr.NewManager()
	manifest := &conduitv1.PluginManifest{Id: "telegram", DisplayName: "Telegram", Description: "desc", Version: "1.2.3", Author: "me"}
	mgr.RegisterInstance("telegram", &pluginmgr.Instance{Name: "telegram", Manifest: manifest, Path: "/x/conduit-plugin-telegram"})
	srv.plugins = mgr
	_ = db.SetSetting(context.Background(), "plugin_telegram_enabled", "false")

	got := listPluginsByID(t, srv)
	tg := got["telegram"]
	if tg == nil || !tg.IsInstalled || tg.IsEnabled || tg.Manifest == nil || tg.Path != "/x/conduit-plugin-telegram" {
		t.Fatalf("telegram mal listado: %+v", tg)
	}
	if tg.Name != "Telegram" || tg.Version != "1.2.3" || tg.Author != "me" || tg.Description != "desc" {
		t.Fatalf("datos del manifiesto no copiados: %+v", tg)
	}
	if tg.Repository != "cestila/conduit-plugin-telegram" {
		t.Fatalf("repositorio: %q", tg.Repository)
	}
	for _, id := range []string{"whatsapp"} {
		p := got[id]
		if p == nil || p.IsInstalled || p.IsEnabled || p.Repository != "cestila/conduit-plugin-"+id || p.Manifest != nil {
			t.Fatalf("%s del catálogo mal listado: %+v", id, p)
		}
	}
	for _, id := range []string{"gmail", "discord"} {
		if _, ok := got[id]; ok {
			t.Fatalf("%s no debe listarse", id)
		}
	}
}

func TestListPluginsEnabledDefaultsTrue(t *testing.T) {
	srv, _ := newMediaTestServer(t)
	mgr := pluginmgr.NewManager()
	mgr.RegisterInstance("discord", &pluginmgr.Instance{Name: "discord", Manifest: &conduitv1.PluginManifest{Id: "discord"}})
	srv.plugins = mgr
	if p := listPluginsByID(t, srv)["discord"]; p == nil || !p.IsEnabled || !p.IsInstalled {
		t.Fatalf("discord debería estar habilitado: %+v", p)
	}
}

type fakePluginInstaller struct {
	spec, version string
	err           error
	removed       string
}

func (f *fakePluginInstaller) Install(_ context.Context, spec, version string) (plugininstall.Result, error) {
	f.spec, f.version = spec, version
	if f.err != nil {
		return plugininstall.Result{}, f.err
	}
	id := spec
	if strings.Contains(spec, "/") {
		parts := strings.Split(spec, "/")
		id = strings.TrimPrefix(parts[len(parts)-1], pluginmgr.BinaryPrefix)
	}
	return plugininstall.Result{ID: id, Version: "v1.2.3", Path: "/p/conduit-plugin-" + id}, nil
}

func (f *fakePluginInstaller) PrepareUpdate(_ context.Context, spec, version string) (*plugininstall.PreparedInstall, error) {
	return nil, errors.New("not implemented in fake")
}

func (f *fakePluginInstaller) Remove(id string) (string, error) {
	f.removed = id
	if f.err != nil {
		return "", f.err
	}
	return "/p/conduit-plugin-" + id, nil
}

func (f *fakePluginInstaller) IsManagedPath(binaryPath string) bool {
	return strings.HasPrefix(binaryPath, "/p/")
}

func (f *fakePluginInstaller) Resolve(spec string) (string, string, error) {
	return plugininstall.New("/p").Resolve(spec)
}

func TestInstallPluginSuccessEnablesAndLoads(t *testing.T) {
	srv, db := newMediaTestServer(t)
	_ = db.SetSetting(context.Background(), "plugin_telegram_enabled", "false")
	fi := &fakePluginInstaller{}
	srv.SetPluginInstaller(fi)
	var loaded string
	srv.SetPluginLoader(func(_ context.Context, path string) error { loaded = path; return nil })

	resp, err := srv.InstallPlugin(context.Background(), &conduitv1.InstallPluginRequest{PluginId: "telegram"})
	if err != nil || !resp.Success {
		t.Fatalf("resp=%+v err=%v", resp, err)
	}
	if fi.spec != "telegram" || fi.version != "" {
		t.Fatalf("instalador: %q %q", fi.spec, fi.version)
	}
	if got := db.GetSetting(context.Background(), "plugin_telegram_enabled", ""); got != "true" {
		t.Fatalf("enabled=%q", got)
	}
	if loaded != "/p/conduit-plugin-telegram" {
		t.Fatalf("loader: %q", loaded)
	}
	if !strings.Contains(resp.Message, "v1.2.3") || !strings.Contains(resp.Message, "/p/conduit-plugin-telegram") {
		t.Fatalf("mensaje: %q", resp.Message)
	}
}

func TestInstallPluginWithoutLoaderOrLoaderFailureNeedsRestart(t *testing.T) {
	for name, withLoader := range map[string]bool{"sin loader": false, "loader falla": true} {
		t.Run(name, func(t *testing.T) {
			srv, db := newMediaTestServer(t)
			srv.SetPluginInstaller(&fakePluginInstaller{})
			if withLoader {
				srv.SetPluginLoader(func(context.Context, string) error { return errors.New("no arranca") })
			}
			resp, err := srv.InstallPlugin(context.Background(), &conduitv1.InstallPluginRequest{PluginId: "whatsapp"})
			if err != nil || !resp.Success {
				t.Fatalf("resp=%+v err=%v", resp, err)
			}
			if !strings.Contains(strings.ToLower(resp.Message), "restart") {
				t.Fatalf("debe pedir reinicio: %q", resp.Message)
			}
			if got := db.GetSetting(context.Background(), "plugin_whatsapp_enabled", ""); got != "true" {
				t.Fatalf("enabled=%q", got)
			}
		})
	}
}

func TestInstallPluginFailureLeavesSettingsUnchanged(t *testing.T) {
	srv, db := newMediaTestServer(t)
	_ = db.SetSetting(context.Background(), "plugin_whatsapp_enabled", "false")
	srv.SetPluginInstaller(&fakePluginInstaller{err: errors.New("checksum mismatch")})
	called := false
	srv.SetPluginLoader(func(context.Context, string) error { called = true; return nil })
	resp, err := srv.InstallPlugin(context.Background(), &conduitv1.InstallPluginRequest{PluginId: "whatsapp"})
	if err != nil || resp.Success || resp.Message != "checksum mismatch" {
		t.Fatalf("resp=%+v err=%v", resp, err)
	}
	if got := db.GetSetting(context.Background(), "plugin_whatsapp_enabled", ""); got != "false" || called {
		t.Fatalf("enabled=%q loader=%v", got, called)
	}
}

func TestInstallPluginWithoutInstallerFails(t *testing.T) {
	srv, db := newMediaTestServer(t)
	resp, err := srv.InstallPlugin(context.Background(), &conduitv1.InstallPluginRequest{PluginId: "whatsapp"})
	if err != nil || resp.Success {
		t.Fatalf("resp=%+v err=%v", resp, err)
	}
	if got := db.GetSetting(context.Background(), "plugin_whatsapp_enabled", "unset"); got != "unset" {
		t.Fatalf("enabled=%q", got)
	}
}

func TestInstallPluginRejectsInvalidSpecs(t *testing.T) {
	srv, _ := newMediaTestServer(t)
	fi := &fakePluginInstaller{}
	srv.SetPluginInstaller(fi)
	for _, id := range []string{"evil/not-a-plugin", "../x", "unknown"} {
		resp, err := srv.InstallPlugin(context.Background(), &conduitv1.InstallPluginRequest{PluginId: id})
		if err != nil || resp.Success || fi.spec != "" {
			t.Fatalf("%q: resp=%+v spec=%q", id, resp, fi.spec)
		}
	}
}

// B16: TogglePlugin surte efecto en caliente: desactivar detiene el plugin y
// activar carga el binario deshabilitado sin reiniciar conduitd.
func TestTogglePluginStopsAndLoadsHot(t *testing.T) {
	srv, db := newMediaTestServer(t)
	ctx := context.Background()
	mgr := pluginmgr.NewManager()
	defer mgr.StopAll()
	manifest := &conduitv1.PluginManifest{Id: "stub", DisplayName: "Stub", Version: "1.0.0"}
	mgr.RegisterInstance("stub", &pluginmgr.Instance{Name: "stub", Manifest: manifest, Path: "/bin/conduit-plugin-stub"})
	srv.plugins = mgr

	var stoppedID string
	srv.SetPluginStopper(func(id string) error { stoppedID = id; return nil })

	resp, err := srv.TogglePlugin(ctx, &conduitv1.TogglePluginRequest{PluginId: "stub", Enable: false})
	if err != nil || !resp.GetSuccess() {
		t.Fatalf("TogglePlugin(false): resp=%+v err=%v", resp, err)
	}
	if stoppedID != "stub" {
		t.Fatalf("stopper llamado con %q, se esperaba stub", stoppedID)
	}
	if got := db.GetSetting(ctx, "plugin_stub_enabled", "true"); got != "false" {
		t.Fatalf("setting = %q, se esperaba false", got)
	}

	// Activar con el plugin ya corriendo no vuelve a cargarlo.
	var loadedPath string
	srv.SetPluginLoader(func(_ context.Context, path string) error { loadedPath = path; return nil })
	mgr.RegisterInstance("stub", &pluginmgr.Instance{Name: "stub", Manifest: manifest, Path: "/bin/conduit-plugin-stub"})
	if _, err := srv.TogglePlugin(ctx, &conduitv1.TogglePluginRequest{PluginId: "stub", Enable: true}); err != nil {
		t.Fatalf("TogglePlugin(true) con plugin corriendo: %v", err)
	}
	if loadedPath != "" {
		t.Fatalf("no debía recargarse un plugin ya corriendo (loader=%q)", loadedPath)
	}

	// Activar un plugin descubierto pero deshabilitado invoca el loader con su binario.
	binPath := filepath.Join(t.TempDir(), "conduit-plugin-stub")
	build := exec.Command("go", "build", "-o", binPath, "./testdata/stubplugin")
	build.Dir = filepath.Join("..", "pluginmgr")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build stub plugin: %v\n%s", err, out)
	}
	mgr2 := pluginmgr.NewManager()
	defer mgr2.StopAll()
	if _, err := mgr2.LaunchDiscovered(ctx, binPath, func(string) bool { return false }); !errors.Is(err, pluginmgr.ErrPluginDisabled) {
		t.Fatalf("LaunchDiscovered deshabilitado: %v", err)
	}
	srv.plugins = mgr2
	loadedPath = ""
	if _, err := srv.TogglePlugin(ctx, &conduitv1.TogglePluginRequest{PluginId: "stub", Enable: true}); err != nil {
		t.Fatalf("TogglePlugin(true) sobre deshabilitado: %v", err)
	}
	if loadedPath != binPath {
		t.Fatalf("loader llamado con %q, se esperaba %q", loadedPath, binPath)
	}
}

// R4-003: si la acción en caliente falla, el ajuste guardado no queda desincronizado.
func TestTogglePluginRollsBackSettingWhenHotActionFails(t *testing.T) {
	srv, db := newMediaTestServer(t)
	ctx := context.Background()
	mgr := pluginmgr.NewManager()
	defer mgr.StopAll()
	manifest := &conduitv1.PluginManifest{Id: "stub", DisplayName: "Stub", Version: "1.0.0"}
	mgr.RegisterInstance("stub", &pluginmgr.Instance{Name: "stub", Manifest: manifest, Path: "/bin/conduit-plugin-stub"})
	srv.plugins = mgr
	srv.SetPluginStopper(func(id string) error { return errors.New("no se pudo detener") })

	if _, err := srv.TogglePlugin(ctx, &conduitv1.TogglePluginRequest{PluginId: "stub", Enable: false}); err == nil {
		t.Fatal("se esperaba error del stopper")
	}
	if got := db.GetSetting(ctx, "plugin_stub_enabled", "true"); got != "true" {
		t.Fatalf("el ajuste debía volver a true, quedó %q", got)
	}
}

// R4-002: dos toggles concurrentes se serializan; el segundo espera al primero.
func TestTogglePluginSerializesConcurrentToggles(t *testing.T) {
	srv, _ := newMediaTestServer(t)
	ctx := context.Background()
	mgr := pluginmgr.NewManager()
	defer mgr.StopAll()
	manifest := &conduitv1.PluginManifest{Id: "stub", DisplayName: "Stub", Version: "1.0.0"}
	mgr.RegisterInstance("stub", &pluginmgr.Instance{Name: "stub", Manifest: manifest, Path: "/bin/conduit-plugin-stub"})
	srv.plugins = mgr

	stopStarted := make(chan struct{})
	releaseStop := make(chan struct{})
	srv.SetPluginStopper(func(id string) error {
		close(stopStarted)
		<-releaseStop
		return mgr.StopPlugin(id)
	})
	var loadedPath string
	srv.SetPluginLoader(func(_ context.Context, path string) error { loadedPath = path; return nil })

	disableDone := make(chan error, 1)
	go func() {
		_, err := srv.TogglePlugin(ctx, &conduitv1.TogglePluginRequest{PluginId: "stub", Enable: false})
		disableDone <- err
	}()
	<-stopStarted

	enableDone := make(chan error, 1)
	go func() {
		_, err := srv.TogglePlugin(ctx, &conduitv1.TogglePluginRequest{PluginId: "stub", Enable: true})
		enableDone <- err
	}()
	select {
	case err := <-enableDone:
		t.Fatalf("el segundo toggle no debía completarse mientras el primero está en curso (err=%v)", err)
	case <-time.After(80 * time.Millisecond):
	}
	close(releaseStop)
	if err := <-disableDone; err != nil {
		t.Fatalf("disable: %v", err)
	}
	if err := <-enableDone; err != nil {
		t.Fatalf("enable: %v", err)
	}
	if loadedPath != "/bin/conduit-plugin-stub" {
		t.Fatalf("tras el disable, el enable debía recargar el plugin (loader=%q)", loadedPath)
	}
}

func TestTogglePluginHotEnablesBootDisabledAndMarksAccountsDisconnected(t *testing.T) {
	srv, db := newMediaTestServer(t)
	ctx := context.Background()
	binPath := filepath.Join(t.TempDir(), "conduit-plugin-stub")
	build := exec.Command("go", "build", "-o", binPath, "./testdata/stubplugin")
	build.Dir = filepath.Join("..", "pluginmgr")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build stub plugin: %v\n%s", err, out)
	}

	mgr := pluginmgr.NewManager()
	defer mgr.StopAll()
	if _, err := mgr.LaunchDiscovered(ctx, binPath, func(string) bool { return false }); !errors.Is(err, pluginmgr.ErrPluginDisabled) {
		t.Fatalf("LaunchDiscovered deshabilitado: %v", err)
	}

	if err := db.SaveAccount(ctx, &conduitv1.ProtoAccount{
		Id:       "acc-stub",
		Provider: conduitv1.Provider_PROVIDER_WHATSAPP,
		Label:    "Stub",
		Status:   "connected",
	}); err != nil {
		t.Fatalf("SaveAccount: %v", err)
	}

	srv.plugins = mgr
	srv.SetPluginDisabler(mgr.DisablePlugin)
	srv.SetPluginLoader(func(lctx context.Context, path string) error {
		_, err := mgr.LaunchDiscovered(lctx, path, func(id string) bool {
			return db.GetSetting(context.Background(), "plugin_"+id+"_enabled", "true") == "true"
		})
		return err
	})

	if _, err := srv.TogglePlugin(ctx, &conduitv1.TogglePluginRequest{PluginId: "stub", Enable: true}); err != nil {
		t.Fatalf("TogglePlugin(true) sobre deshabilitado al arranque falló: %v", err)
	}
	if _, ok := mgr.GetInstance("stub"); !ok {
		t.Fatal("el plugin debía quedar activo tras TogglePlugin(true)")
	}

	if _, err := srv.TogglePlugin(ctx, &conduitv1.TogglePluginRequest{PluginId: "stub", Enable: false}); err != nil {
		t.Fatalf("TogglePlugin(false): %v", err)
	}
	if _, ok := mgr.GetInstance("stub"); ok {
		t.Fatal("el plugin debía detenerse tras TogglePlugin(false)")
	}
	found := mgr.Discovered()
	if len(found) != 1 || found[0].Running {
		t.Fatalf("el plugin deshabilitado debía seguir visible con Running=false, obtenido: %+v", found)
	}
	if err := db.UpdateAccountsStatusByProvider(ctx, "whatsapp", "connected", ""); err != nil {
		t.Fatalf("UpdateAccountsStatusByProvider: %v", err)
	}
	if _, err := srv.TogglePlugin(ctx, &conduitv1.TogglePluginRequest{PluginId: "whatsapp", Enable: false}); err != nil {
		t.Fatalf("TogglePlugin(whatsapp, false): %v", err)
	}
	accs, err := db.ListAccounts(ctx)
	if err != nil || len(accs) != 1 || accs[0].GetStatus() != "disconnected" {
		t.Fatalf("las cuentas del proveedor deshabilitado debían quedar disconnected: %+v err=%v", accs, err)
	}
}
