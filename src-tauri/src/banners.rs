//! Whether macOS shows Qanary's banners.
//!
//! The banners go out through `tauri-plugin-notification`, which answers "granted" on every desktop.
//! macOS drops a banner of an app that is not allowed, with no error, so the permission is read here.

use serde::Serialize;

/// Mirrored by `BannerPermission` in `src/api.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub enum BannerPermission {
    Allowed,
    /// Refused, or allowed with banners turned off.
    Blocked,
    /// macOS has not asked the user yet.
    NotAsked,
    /// Another system, or not started from an app bundle.
    Unknown,
}

#[tauri::command]
pub async fn banner_permission() -> BannerPermission {
    #[cfg(target_os = "macos")]
    return macos::permission().await;
    #[cfg(not(target_os = "macos"))]
    BannerPermission::Unknown
}

/// Open Qanary's page in System Settings, Notifications. Does nothing on other systems.
#[tauri::command]
pub async fn open_notification_settings(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let id = app.config().identifier.clone();
        tauri::async_runtime::spawn_blocking(move || macos::open_settings(&id))
            .await
            .map_err(|e| e.to_string())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Ok(())
    }
}

/// At launch: let macOS ask the user, if it never did. Otherwise the first outage would only bring up
/// that question, and its own banner would be lost.
pub fn ask_once() {
    #[cfg(target_os = "macos")]
    tauri::async_runtime::spawn(async {
        if macos::permission().await == BannerPermission::NotAsked {
            macos::ask();
        }
    });
}

#[cfg(target_os = "macos")]
mod macos {
    use super::BannerPermission;
    use block2::RcBlock;
    use objc2_user_notifications::{
        UNAlertStyle, UNAuthorizationOptions, UNAuthorizationStatus, UNNotificationSetting,
        UNNotificationSettings, UNUserNotificationCenter,
    };
    use std::ptr::NonNull;
    use std::sync::Mutex;
    use std::time::Duration;
    use tokio::sync::oneshot;

    pub async fn permission() -> BannerPermission {
        // Without an app bundle (`tauri dev`, `cargo test`) `currentNotificationCenter` throws an
        // Objective-C exception, which would end the process. macOS 10.13 lacks the framework (see
        // build.rs).
        let framework = "/System/Library/Frameworks/UserNotifications.framework";
        if crate::commands::app_bundle().is_none() || !std::path::Path::new(framework).exists() {
            return BannerPermission::Unknown;
        }
        match tokio::time::timeout(Duration::from_secs(5), read()).await {
            Ok(Ok(permission)) => permission,
            _ => BannerPermission::Unknown,
        }
    }

    /// Ask macOS for the settings; it answers later, on a thread of its own. Not `async`: the
    /// Objective-C objects may not be held across an `.await`.
    fn read() -> oneshot::Receiver<BannerPermission> {
        let (tx, rx) = oneshot::channel();
        // A block can be called more than once as far as Rust knows, and `send` uses up the sender.
        let tx = Mutex::new(Some(tx));
        let done = RcBlock::new(move |settings: NonNull<UNNotificationSettings>| {
            // SAFETY: macOS passes a live object, valid for this call.
            let permission = judge(unsafe { settings.as_ref() });
            if let Some(tx) = tx.lock().unwrap().take() {
                let _ = tx.send(permission);
            }
        });
        UNUserNotificationCenter::currentNotificationCenter()
            .getNotificationSettingsWithCompletionHandler(&done);
        rx
    }

    fn judge(settings: &UNNotificationSettings) -> BannerPermission {
        match settings.authorizationStatus() {
            UNAuthorizationStatus::NotDetermined => BannerPermission::NotAsked,
            UNAuthorizationStatus::Denied => BannerPermission::Blocked,
            UNAuthorizationStatus::Authorized
                if settings.alertSetting() == UNNotificationSetting::Disabled
                    || settings.alertStyle() == UNAlertStyle::None =>
            {
                BannerPermission::Blocked
            }
            UNAuthorizationStatus::Authorized => BannerPermission::Allowed,
            _ => BannerPermission::Unknown,
        }
    }

    /// Only after `permission` answered `NotAsked`, which also proves the app bundle.
    pub fn ask() {
        let options = UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound;
        let done = RcBlock::new(|_granted, _error| {}); // `permission` reads the answer when needed
        UNUserNotificationCenter::currentNotificationCenter()
            .requestAuthorizationWithOptions_completionHandler(options, &done);
    }

    pub fn open_settings(id: &str) -> Result<(), String> {
        const PAGE: &str = "x-apple.systempreferences:com.apple.Notifications-Settings.extension";
        let open = |url: &str| {
            std::process::Command::new("/usr/bin/open")
                .arg(url)
                .status()
                .is_ok_and(|s| s.success())
        };
        // The second is the page with every app.
        if open(&format!("{PAGE}?id={id}")) || open(PAGE) {
            Ok(())
        } else {
            Err("Couldn't open System Settings.".into())
        }
    }
}
