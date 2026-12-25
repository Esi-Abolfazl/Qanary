fn main() {
    // macOS 10.13 has no UserNotifications framework (banners.rs). A normal link to it would stop the
    // whole app from starting there; a weak one only leaves it out.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rustc-link-arg-bins=-Wl,-weak_framework,UserNotifications");
    }
    tauri_build::build()
}
