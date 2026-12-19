fn main() {
    // Cliente gRPC (T4b): el contrato es el mismo `sdk/proto/conduit.proto` que
    // cargaba `gui/conduit-client.js`. Se genera el cliente tonic (sin server) y
    // un FileDescriptorSet que `src/grpc.rs` usa para serializar las respuestas
    // con la misma forma JSON que producía proto-loader.
    let proto = "../../sdk/proto/conduit.proto";
    println!("cargo:rerun-if-changed={}", proto);
    let descriptor_path =
        std::path::PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR must be set"))
            .join("conduit_descriptor.bin");
    tonic_build::configure()
        // Solo mensajes: el cliente se arma con `tonic::client::Grpc` genérico en
        // `src/grpc.rs` (el `Connect` de `PluginService` choca con el `connect`
        // asociado que genera tonic-build para los clientes).
        .build_client(false)
        .build_server(false)
        .file_descriptor_set_path(descriptor_path)
        .compile_protos(&[proto], &["../../sdk/proto"])
        .expect("failed to compile sdk/proto/conduit.proto");
    tauri_build::build()
}
