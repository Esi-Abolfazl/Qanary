//! Qanary's banners: sending them, and whether macOS shows them.
//!
//! macOS has two notification systems, and an app may use only one: after its first call to the new
//! one (`UNUserNotificationCenter`), macOS silently refuses every banner sent through the old one.
//! `tauri-plugin-notification` uses the old one, which can't tell whether the user allowed banners.
//! So on macOS everything goes through the new one, here. The plugin sends the banners where the new
//! one doesn't exist: other systems, a dev build with no app bundle, macOS 10.13.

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
pub async fn show_banner(app: tauri::AppHandle, title: String, body: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    if macos::available() {
        return macos::show(&title, &body).await;
    }
    use tauri_plugin_notification::NotificationExt;
    let banner = app.notification().builder().title(title).body(body);
    banner.show().map_err(|e| e.to_string())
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
pub fn init() {
    #[cfg(target_os = "macos")]
    macos::show_in_front();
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
    use block2::{DynBlock, RcBlock};
    use objc2::rc::Retained;
    use objc2::runtime::{NSObject, NSObjectProtocol, ProtocolObject};
    use objc2::{define_class, msg_send, AnyThread};
    use objc2_foundation::{NSError, NSString};
    use objc2_user_notifications::{
        UNAlertStyle, UNAuthorizationOptions, UNAuthorizationStatus, UNMutableNotificationContent,
        UNNotification, UNNotificationPresentationOptions, UNNotificationRequest,
        UNNotificationSetting, UNNotificationSettings, UNUserNotificationCenter,
        UNUserNotificationCenterDelegate,
    };
    use std::ptr::NonNull;
    use std::sync::Mutex;
    use std::time::Duration;
    use tokio::sync::oneshot;

    define_class!(
        // SAFETY: NSObject has no rules for subclasses, and there is no `Drop`.
        #[unsafe(super(NSObject))]
        #[name = "QanaryBannerDelegate"]
        struct Delegate;

        unsafe impl NSObjectProtocol for Delegate {}

        unsafe impl UNUserNotificationCenterDelegate for Delegate {
            #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
            fn will_present(
                &self,
                _center: &UNUserNotificationCenter,
                _banner: &UNNotification,
                done: &DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
            ) {
                // `Alert` is the name that macOS 10.14 and 10.15 know too.
                #[allow(deprecated)]
                done.call((UNNotificationPresentationOptions::Alert,));
            }
        }
    );

    /// Without an app bundle (`tauri dev`, `cargo test`) `currentNotificationCenter` throws an
    /// Objective-C exception, which would end the process. macOS 10.13 lacks the framework (see
    /// build.rs).
    pub fn available() -> bool {
        let framework = "/System/Library/Frameworks/UserNotifications.framework";
        crate::commands::app_bundle().is_some() && std::path::Path::new(framework).exists()
    }

    /// macOS shows no banner of the app in front unless its delegate asks for it.
    pub fn show_in_front() {
        if !available() {
            return;
        }
        // SAFETY: `init` is NSObject's, and the class has no fields to set up.
        let delegate: Retained<Delegate> = unsafe { msg_send![Delegate::alloc(), init] };
        UNUserNotificationCenter::currentNotificationCenter()
            .setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        std::mem::forget(delegate); // macOS keeps only a weak reference
    }

    /// Hand one banner to macOS. An error means that it was refused, mostly for lack of permission.
    pub async fn show(title: &str, body: &str) -> Result<(), String> {
        match tokio::time::timeout(Duration::from_secs(5), send(title, body)).await {
            Ok(Ok(None)) => Ok(()),
            Ok(Ok(Some(error))) => Err(error),
            _ => Err("macOS didn't answer".into()),
        }
    }

    /// Not `async`, like `read`.
    fn send(title: &str, body: &str) -> oneshot::Receiver<Option<String>> {
        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(title));
        content.setBody(&NSString::from_str(body));
        // A repeated id would replace the older banner in Notification Center.
        let id = NSString::from_str(&uuid::Uuid::new_v4().to_string());
        let request =
            UNNotificationRequest::requestWithIdentifier_content_trigger(&id, &content, None);
        let (tx, rx) = oneshot::channel();
        let tx = Mutex::new(Some(tx));
        let done = RcBlock::new(move |error: *mut NSError| {
            // SAFETY: null, or a live object, valid for this call.
            let error = unsafe { error.as_ref() }.map(|e| e.localizedDescription().to_string());
            if let Some(tx) = tx.lock().unwrap().take() {
                let _ = tx.send(error);
            }
        });
        UNUserNotificationCenter::currentNotificationCenter()
            .addNotificationRequest_withCompletionHandler(&request, Some(&done));
        rx
    }

    pub async fn permission() -> BannerPermission {
        if !available() {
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
