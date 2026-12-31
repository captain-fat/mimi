// SPDX-License-Identifier: MIT
// Copyright (c) 2026 wangzhuo

//! The menu bar item. Its visibility follows the Dock / menu bar setting, its
//! title carries the active engine's speed when the content setting asks for
//! it, and clicking it toggles the overview panel beneath the status item.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager};

#[cfg(target_os = "macos")]
use objc2::{define_class, MainThreadMarker};
#[cfg(target_os = "macos")]
use objc2_app_kit::{NSFont, NSFontWeightRegular, NSPanel, NSResponder, NSWindow};
#[cfg(target_os = "macos")]
use objc2_foundation::NSObject;

#[cfg(target_os = "macos")]
define_class!(
    #[unsafe(super(NSPanel, NSWindow, NSResponder, NSObject))]
    #[thread_kind = objc2::MainThreadOnly]
    #[name = "MimiTrayPanel"]
    struct MimiTrayPanel;

    impl MimiTrayPanel {
        /// Allow Escape and `windowDidBecomeKey:` / `windowDidResignKey:` auto-refresh
        /// and click-away dismissal to work on the non-activating panel.
        #[unsafe(method(canBecomeKeyWindow))]
        fn can_become_key_window(&self) -> bool {
            true
        }

        /// Never take main-window status away from the app's main window.
        #[unsafe(method(canBecomeMainWindow))]
        fn can_become_main_window(&self) -> bool {
            false
        }

        /// 点击穿透：透明区的鼠标事件（类型 1–7：左/右键按下/抬起/拖拽 +
        /// 移动）落在可点矩形之外时，整窗切 ignoresMouseEvents 并把该事件
        /// 按同屏幕坐标合成 CGEvent 注入——窗口服务器跳过本窗口、把事件递
        /// 给下方的任意窗口（含其他应用与桌面）。hitTest 返回 nil 只丢事件
        /// 不会自动落到下层，所以必须在 sendEvent 层做。
        #[unsafe(method(sendEvent:))]
        fn send_event(&self, event: &objc2_app_kit::NSEvent) {
            let etype = event.r#type().0;
            // NSEventType 与 CGEventType 的 1–7 数值一致。
            if (1..=7).contains(&etype) {
                let point = event.locationInWindow();
                let frame = self.ns_window().frame();
                let rects = PANEL_HIT_RECTS
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                // 空矩形（加载期回落）= 整窗可点，不穿透。
                let transparent =
                    !rects.is_empty() && !point_in_rects(point, &rects, frame.size.height);
                if transparent {
                    let window = self.ns_window();
                    if !window.ignoresMouseEvents() {
                        window.setIgnoresMouseEvents(true);
                    }
                    // 窗口坐标 → 屏幕坐标（AppKit，左下原点）。
                    post_mouse_cg_event(
                        etype as u32,
                        objc2_foundation::NSPoint::new(
                            frame.origin.x + point.x,
                            frame.origin.y + point.y,
                        ),
                        event.modifierFlags().bits(),
                        event.clickCount() as i64,
                    );
                    return;
                }
            }
            // super 查找从传入的类自身起（objc_msgSendSuper 含 super_class
            // 本身）：传 Self 会命中 MimiTrayPanel 自己的 sendEvent: 无限递归
            // 爆栈（实测崩溃报告）。传 NSWindow：NSPanel 不重写这两个方法，
            // 拿到的就是 NSWindow 的实现。
            unsafe {
                objc2::msg_send![
                    super(self, <NSWindow as objc2::ClassType>::class()),
                    sendEvent: event
                ]
            }
        }

        /// 矩形之外 hitTest 返回 nil，WKWebView 不吃事件；矩形之内走
        /// NSWindow 常规 hitTest 找最深视图。
        #[unsafe(method(hitTest:))]
        fn hit_test(&self, point: objc2_foundation::NSPoint) -> *mut NSObject {
            let frame = self.ns_window().frame();
            let rects = PANEL_HIT_RECTS
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if !rects.is_empty() && !point_in_rects(point, &rects, frame.size.height) {
                return std::ptr::null_mut();
            }
            unsafe {
                objc2::msg_send![
                    super(self, <NSWindow as objc2::ClassType>::class()),
                    hitTest: point
                ]
            }
        }

        /// 光标哨兵（50ms NSTimer，挂在面板自身上）：按光标位置开关整窗
        /// 鼠标穿透。sendEvent 只接“穿透切换生效前面板仍收到事件”的漏网
        /// 情形，常态切换靠这里：
        /// - 光标在可点矩形内 → ignoresMouseEvents = false，头部/按钮正常收事件；
        /// - 光标在透明区 → ignoresMouseEvents = true，窗口服务器把事件直接
        ///   路由给下层窗口，同时注入 mouseMoved 维持下层窗口的悬停态；
        /// - 无矩形（加载期）→ 整窗可点回落。
        #[unsafe(method(cursorTick:))]
        fn cursor_tick(&self, _timer: &objc2_foundation::NSTimer) {
            let window = self.ns_window();
            if !window.isVisible() {
                return;
            }
            let rects = PANEL_HIT_RECTS
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if rects.is_empty() {
                if window.ignoresMouseEvents() {
                    window.setIgnoresMouseEvents(false);
                }
                return;
            }
            let cursor = objc2_app_kit::NSEvent::mouseLocation();
            let frame = window.frame();
            // 光标是屏幕坐标 → 窗口左上原点 CSS 坐标（与 rects 同口径）。
            let cx = cursor.x - frame.origin.x;
            let cy = frame.origin.y + frame.size.height - cursor.y;
            let over_hit_rect = rects.iter().any(|&[x, y, w, h]| {
                cx >= x && cx <= x + w && cy >= y && cy <= y + h
            });
            if over_hit_rect {
                if window.ignoresMouseEvents() {
                    window.setIgnoresMouseEvents(false);
                }
            } else {
                if !window.ignoresMouseEvents() {
                    window.setIgnoresMouseEvents(true);
                }
                // NSEventTypeMouseMoved = 5；注入移动事件维持下层窗口悬停态。
                post_mouse_cg_event(5, cursor, 0, 0);
            }
        }
    }
);

#[cfg(target_os = "macos")]
impl MimiTrayPanel {
    /// 自身对应的 NSWindow 视图：class swap 后实例按 NSWindow 布局，
    /// 直接 reinterpret 指针调 NSWindow 方法（define_class 的 impl 块里
    /// 只能放 ObjC 方法，普通辅助函数得另开一个块）。
    fn ns_window(&self) -> &NSWindow {
        unsafe { &*(self as *const Self as *const NSWindow) }
    }
}

/// 把鼠标事件按给定屏幕坐标（AppKit 全局，左下原点）合成 CGEvent 投递到
/// HID 事件流：窗口服务器像处理真实硬件事件一样把它派发给光标处的窗口。
/// 调用方已把本窗口置 ignoresMouseEvents，于是被跳过、事件落到下层窗口。
/// NSEventType 与 CGEventType 的 1–7 数值一致（左/右键按下/抬起/拖拽 + 移动）。
#[cfg(target_os = "macos")]
fn post_mouse_cg_event(
    etype: u32,
    screen_point: objc2_foundation::NSPoint,
    modifier_bits: usize,
    click_count: i64,
) {
    use objc2_core_graphics::{
        CGEvent, CGEventField, CGEventFlags, CGEventTapLocation, CGEventType, CGMouseButton,
    };
    let Some(mtm) = objc2::MainThreadMarker::new() else {
        return;
    };
    let Some(screen) = objc2_app_kit::NSScreen::mainScreen(mtm) else {
        return;
    };
    let frame = screen.frame();
    // AppKit 全局坐标（左下原点）→ CG 全局坐标（主屏左上原点，y 向下）。
    let cg_point = objc2_core_foundation::CGPoint {
        x: screen_point.x,
        y: frame.origin.y + frame.size.height - screen_point.y,
    };
    // 右键系类型（3/4/7）用右键，其余（含移动）用左键。
    let button = if matches!(etype, 3 | 4 | 7) { 1 } else { 0 };
    let Some(cg_event) =
        CGEvent::new_mouse_event(None, CGEventType(etype), cg_point, CGMouseButton(button))
    else {
        return;
    };
    CGEvent::set_flags(Some(&cg_event), CGEventFlags(modifier_bits as u64));
    CGEvent::set_integer_value_field(
        Some(&cg_event),
        CGEventField::MouseEventClickState,
        click_count,
    );
    CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&cg_event));
}

/// 点击穿透的可点矩形（CSS 像素，窗口左上角原点，[x, y_from_top, w, h]）。
/// 前端布局变化后上报；顶边锚定：窗口高度随内容变化时头部等顶部元素
/// 的位置不变，Rust 侧用实时 frame 高把左上原点 y 翻成 AppKit 左下原点
/// 再比较，矩形不会因高度变化而失准。hitTest/哨兵在主线程读，Mutex 即可。
pub static PANEL_HIT_RECTS: std::sync::Mutex<Vec<[f64; 4]>> = std::sync::Mutex::new(Vec::new());

/// 命中判定：point 是 AppKit 窗口坐标（左下原点），rects 是左上原点
/// CSS 像素。把 point 的 y 翻成左上原点（frame_height - y）后直接比较。
#[cfg(target_os = "macos")]
fn point_in_rects(point: objc2_foundation::NSPoint, rects: &[[f64; 4]], frame_height: f64) -> bool {
    let ty = frame_height - point.y;
    rects
        .iter()
        .any(|&[x, y, w, h]| point.x >= x && point.x <= x + w && ty >= y && ty <= y + h)
}

use crate::engine::runtime::EngineRuntimeView;
use crate::metrics::MetricsSnapshot;
use crate::state::AppState;

/// The menu bar icon source, shared with the initial build so re-applying the
/// content setting can put the same picture back after `"speed"` removed it.
const TRAY_ICON_BYTES: &[u8] = include_bytes!("../icons/128x128.png");

/// The panel window's logical width, used to center it under the status item.
/// Keep in step with the panel window's `width` in `tauri.conf.json`.
const PANEL_WIDTH: f64 = 420.0;
/// The panel window's logical height, used to clamp it into the work area.
const PANEL_HEIGHT: f64 = 560.0;
/// Gap between the status item and the panel's top edge.
const PANEL_TOP_GAP: f64 = 4.0;

/// Whether the left mouse button is down on the status item: set by the tray's
/// press event and cleared by the release event that toggles the panel. The
/// focus-loss dismissal checks it so it leaves that toggle alone.
static TRAY_LEFT_PRESSED: AtomicBool = AtomicBool::new(false);

/// What the status item currently shows. The engine poller refreshes once a
/// second; this cache keeps a no-change refresh from dispatching to the main
/// thread for a menu bar that already says exactly this.
#[derive(Clone, PartialEq)]
pub struct Render {
    pub title: Option<String>,
    pub icon: bool,
}

/// Build the menu bar icon. The icon exists for the whole run and only its
/// visibility follows the setting, so flipping "仅 Dock / Dock + 菜单栏 / 仅
/// 菜单栏" in Settings takes effect without a restart.
pub fn install(app: &mut tauri::App) -> Option<tauri::tray::TrayIcon> {
    let icon = tauri::image::Image::from_bytes(TRAY_ICON_BYTES)
        .ok()
        .map(|image| image.to_owned());
    let mut builder = TrayIconBuilder::with_id("mimi-tray").tooltip("MIMI");
    if let Some(icon) = icon {
        builder = builder.icon(icon);
    }
    builder
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state,
                ..
            } = event
            {
                match button_state {
                    MouseButtonState::Down => {
                        TRAY_LEFT_PRESSED.store(true, Ordering::Relaxed);
                    }
                    MouseButtonState::Up => {
                        TRAY_LEFT_PRESSED.store(false, Ordering::Relaxed);
                        toggle_panel(tray);
                    }
                }
            }
        })
        .build(app)
        .ok()
}

/// Give the status item's title the monospaced-digit system font. The menu
/// bar font's digits are proportional, so a reading growing from "288" to
/// "1.2K" would change the item's width and shove the icons to its left;
/// monospaced digits make the fixed-width title measure the same on every
/// tick. Best-effort: failing leaves the default font, and the padded title
/// still narrows the jitter.
pub fn apply_title_font(tray: &tauri::tray::TrayIcon) {
    let _ = tray;
    #[cfg(target_os = "macos")]
    {
        let _ = tray.with_inner_tray_icon(|inner| {
            let Some(item) = inner.ns_status_item() else {
                return;
            };
            let Some(mtm) = MainThreadMarker::new() else {
                return;
            };
            let Some(button) = item.button(mtm) else {
                return;
            };
            // 13pt is the size the menu bar renders titles with. The weight
            // is an extern static, hence the unsafe block.
            let font = unsafe {
                NSFont::monospacedDigitSystemFontOfSize_weight(13.0, NSFontWeightRegular)
            };
            button.setFont(Some(&font));
        });
    }
}

/// Point the status item at the requested Dock / menu bar mode and render it.
/// `"dock"` keeps only the Dock icon, `"dock+menubar"` shows both, and
/// `"menubar"` drops the Dock icon. The icon stays registered either way, so
/// this takes effect without restarting the app.
pub fn apply_mode(state: &Arc<AppState>, mode: &str) -> Result<(), String> {
    if !matches!(mode, "dock" | "dock+menubar" | "menubar") {
        return Err("菜单栏图标模式应为 dock、dock+menubar 或 menubar".into());
    }
    // The stored setting is recorded a moment later by update_settings; keep
    // the in-memory value in step now so the refresh renders the new mode.
    state.settings.write().value.tray_icon = mode.to_string();
    state.set_tray_visible(mode != "dock")?;
    #[cfg(target_os = "macos")]
    {
        let policy = if mode == "menubar" {
            tauri::ActivationPolicy::Accessory
        } else {
            tauri::ActivationPolicy::Regular
        };
        state
            .app
            .set_activation_policy(policy)
            .map_err(|error| error.to_string())?;
    }
    refresh(state);
    Ok(())
}

/// Set what the menu bar item carries and render it immediately; the caller
/// records the setting afterwards.
pub fn apply_content(state: &Arc<AppState>, content: &str) -> Result<(), String> {
    if !matches!(content, "icon" | "icon+speed" | "speed") {
        return Err("菜单栏内容应为 icon、icon+speed 或 speed".into());
    }
    state.settings.write().value.tray_content = content.to_string();
    refresh(state);
    Ok(())
}

/// Re-render the status item from the current settings and engine state. The
/// engine poller calls this once a second; readings that did not change skip
/// the main-thread dispatch entirely.
pub fn refresh(state: &AppState) {
    if state.settings.read().value.tray_icon == "dock" {
        return;
    }
    let content = state.settings.read().value.tray_content.clone();
    let snapshot = state.meter.snapshot();
    let title = speed_title(state, &content, &snapshot);
    // "speed" with nothing to show would leave an empty, unclickable item; the
    // icon keeps it visible and clickable.
    let icon = content != "speed" || title.is_none();
    let render = Render { title, icon };
    // Startup's reconcile emits engine views before the status item exists:
    // remember nothing then, or the first refresh after install would consider
    // itself already applied and leave the item without its icon or title.
    let tray = state.tray.lock();
    let Some(tray) = tray.as_ref() else {
        return;
    };
    let (icon_changed, title_changed) = {
        let cache = state.tray_render.lock();
        match cache.as_ref() {
            None => (true, true),
            Some(prev) => (prev.icon != render.icon, prev.title != render.title),
        }
    };
    if !(icon_changed || title_changed) {
        return;
    }
    let mut applied = true;
    if icon_changed {
        applied &= if render.icon {
            match tauri::image::Image::from_bytes(TRAY_ICON_BYTES) {
                Ok(image) => tray.set_icon(Some(image)).is_ok(),
                Err(_) => false,
            }
        } else {
            tray.set_icon(None).is_ok()
        };
    }
    if title_changed {
        applied &= tray.set_title(render.title.as_deref()).is_ok();
    }
    // The cache records what the status item actually took: a failed native
    // call must stay retryable on the next refresh.
    if applied {
        let mut cache = state.tray_render.lock();
        *cache = Some(render.clone());
    }
}

/// Configure the tray panel as a non-activating floating `NSPanel`. 钉住
/// （settings.panelPinned）决定两档行为：
/// - 钉住：`NSPopUpMenuWindowLevel` + 全空间，跨所有桌面置顶，含别的应用
///   的全屏空间；
/// - 未钉住：`NSNormalWindowLevel`，与普通窗口同级、会被盖住，只留在
///   当前空间，失焦即收起。
///
/// Safe to call repeatedly: every mutation is guarded or idempotent.
pub fn configure_panel<R: tauri::Runtime>(panel: &tauri::WebviewWindow<R>) {
    #[cfg(target_os = "macos")]
    {
        use objc2::runtime::AnyObject;
        use objc2::ClassType;
        use objc2_app_kit::{
            NSNormalWindowLevel, NSPopUpMenuWindowLevel, NSWindowCollectionBehavior,
            NSWindowStyleMask,
        };
        // 钉住状态决定层级与空间行为。
        let pinned = panel
            .app_handle()
            .try_state::<Arc<AppState>>()
            .map(|state| state.settings.read().value.panel_pinned)
            .unwrap_or(false);
        let Ok(raw) = panel.ns_window() else {
            return;
        };
        if raw.is_null() {
            return;
        }
        let panel_cls = MimiTrayPanel::class();
        // Step 1: swap the runtime class to MimiTrayPanel once. Use raw FFI
        // instead of `AnyObject::set_class` because objc2's wrapper debug-asserts
        // exact instance-size equality; TaoWindow carries 2 bytes of non-Drop
        // ivars (536 bytes vs NSPanel's 528 bytes), so the wrapper would panic
        // in debug builds.
        let current_cls = unsafe { &*(raw as *const AnyObject) }.class();
        if current_cls != panel_cls
            && NSPanel::class().instance_size() == NSWindow::class().instance_size()
            && panel_cls.instance_size() <= current_cls.instance_size()
        {
            unsafe {
                objc2::ffi::object_setClass(raw.cast(), panel_cls);
            }
        }
        // NSWindow is a pointer-sized wrapper around the Objective-C object,
        // so the raw handle borrows as a reference for the window's lifetime.
        let window = unsafe { &*(raw as *const NSWindow) };
        // Step 2: add `NonactivatingPanel` after the class swap so clicking the
        // panel never activates MIMI over a fullscreen app. Restore first
        // responder because `setStyleMask:` can rebuild the window's frame view.
        let mask = window.styleMask();
        if !mask.contains(NSWindowStyleMask::NonactivatingPanel) {
            window.setStyleMask(mask | NSWindowStyleMask::NonactivatingPanel);
            if let Some(content_view) = window.contentView() {
                let _ = window.makeFirstResponder(Some(&content_view));
            }
        }
        // Step 3: configure NSPanel-specific properties once converted.
        let is_panel = unsafe { &*(raw as *const AnyObject) }.class() == panel_cls;
        if is_panel {
            let ns_panel = unsafe { &*(raw as *const NSPanel) };
            if !ns_panel.isFloatingPanel() {
                ns_panel.setFloatingPanel(true);
            }
            ns_panel.setBecomesKeyOnlyIfNeeded(false);
            ns_panel.setWorksWhenModal(true);
        }
        // Step 4: apply level and space behavior AFTER `setFloatingPanel(true)`,
        // which resets the window level back to `NSFloatingWindowLevel` (3).
        // `hidesOnDeactivate` defaults to YES on NSPanel and must be cleared so
        // the non-activating panel stays visible while another app is active.
        // Do not combine `MoveToActiveSpace` with `CanJoinAllSpaces` — AppKit
        // rejects that combination.
        window.setHidesOnDeactivate(false);
        if pinned {
            window.setLevel(NSPopUpMenuWindowLevel);
            window.setCollectionBehavior(
                NSWindowCollectionBehavior::CanJoinAllSpaces
                    | NSWindowCollectionBehavior::FullScreenAuxiliary
                    | NSWindowCollectionBehavior::IgnoresCycle,
            );
        } else {
            // 未钉住 = 真的不置顶：NSNormalWindowLevel 与普通窗口同级，
            // 会被其他窗口盖住（NSFloatingWindowLevel 仍是浮动层，压在所有
            // 普通窗口之上，用户感知仍是“置顶”）。
            window.setLevel(NSNormalWindowLevel);
            window.setCollectionBehavior(NSWindowCollectionBehavior::empty());
        }
        // Step 5: 光标哨兵——50ms 定时器挂在面板自身上（定时器强引用
        // target，面板生命周期即应用生命周期）。首次 configure_panel 来自
        // setup（主线程），定时器落在主 RunLoop；set_panel_pinned 命令后续
        // 也会调到这里，静态锁保证只调度一次。
        static CURSOR_WATCH_SCHEDULED: AtomicBool = AtomicBool::new(false);
        if !CURSOR_WATCH_SCHEDULED.swap(true, Ordering::Relaxed) {
            let target: &AnyObject = unsafe { &*(raw as *const AnyObject) };
            let timer = unsafe {
                objc2_foundation::NSTimer::scheduledTimerWithTimeInterval_target_selector_userInfo_repeats(
                    0.05,
                    target,
                    objc2::sel!(cursorTick:),
                    None,
                    true,
                )
            };
            // scheduledTimer 返回自动释放的定时器；泄漏句柄让它活到应用结束。
            std::mem::forget(timer);
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = panel;
    }
}

/// Show the panel above fullscreen apps without activating MIMI. Tauri's
/// `set_focus()` calls `NSApp.activateIgnoringOtherApps(true)`, which breaks
/// non-activating overlay semantics and can pull focus away from the fullscreen
/// space.
/// 上屏时把 alpha 恢复到设置值：tao 创建窗口时 alphaValue 初始为 0，而 Tauri
/// 的 `show()`（orderFront）不会恢复它——前端在窗口隐藏期就按 settings 调过
/// set_panel_opacity，若那次落在窗口创建前或 alpha 为 0 的窗口上，面板就会以
/// 全透明上屏（is_visible 仍为 true，肉眼却什么都看不见）。
pub fn show_panel_macos<R: tauri::Runtime>(panel: &tauri::WebviewWindow<R>) {
    let Ok(raw) = panel.ns_window() else {
        let _ = panel.show();
        return;
    };
    if raw.is_null() {
        let _ = panel.show();
        return;
    }
    let window = unsafe { &*(raw as *const NSWindow) };
    // alpha 恒为 1：透明度改由前端卡片背景 color-mix 调淡（方案 A），
    // 窗口本身不再半透；这里只保证 tao 初始 alpha=0 的窗口上屏时不透明。
    let alpha = 1.0;
    window.setAlphaValue(alpha);
    // 光标在透明区时哨兵会把 ignoresMouseEvents 置 true；上屏先恢复可点，
    // 哨兵随后按光标位置再切换。
    window.setIgnoresMouseEvents(false);
    window.orderFrontRegardless();
    window.makeKeyAndOrderFront(None);
    let frame = window.frame();
    eprintln!(
        "[panel] show_panel_macos: alpha={alpha:.2} frame=({}, {}, {}x{})",
        frame.origin.x, frame.origin.y, frame.size.width, frame.size.height,
    );
}

/// Whether the panel has ever become the key window. A non-activating NSPanel
/// may never become key when the main window is hidden right after the panel
/// shows, yet tao still fires `Focused(false)`; auto-hiding on that would
/// retract the panel the instant it appears. Only auto-hide after the panel
/// has actually held focus at least once.
static PANEL_HAS_BEEN_FOCUSED: AtomicBool = AtomicBool::new(false);

/// Milliseconds to wait after a focus loss before hiding. Dragging the opacity
/// slider or clicking a panel button can momentarily drop key-window status
/// (WKWebView range inputs start a system drag session on macOS); if the panel
/// regains focus within the grace period it was transient, not a click-away.
const PANEL_FOCUS_LOSS_GRACE_MS: u64 = 350;

/// Timestamp (ms since UNIX_EPOCH) of the panel's most recent focus loss; 0
/// when it currently holds focus. `set_panel_focused(true)` clears it.
static PANEL_FOCUS_LOST_AT_MS: AtomicU64 = AtomicU64::new(0);

/// Whether the panel is currently being dragged by the user (header drag or
/// opacity slider). `performWindowDrag` blocks the main thread for the entire
/// drag; focus-loss events queue behind it and fire the instant it returns,
/// by which time the 350ms grace period has already elapsed. The frontend
/// sets this flag on mousedown and clears it on mouseup so the focus-loss
/// handler can skip hiding during a drag.
static PANEL_DRAGGING: AtomicBool = AtomicBool::new(false);

/// Set by the frontend when a drag begins (header mousedown or slider
/// interaction). Cleared on mouseup / drag end.
pub fn set_panel_dragging(dragging: bool) {
    PANEL_DRAGGING.store(dragging, Ordering::Relaxed);
}

/// Whether a panel drag is in flight. `set_panel_size` reads it to skip
/// re-anchoring while the user drags: `performWindowDrag` blocks the main
/// thread, so size commands queued during the drag would otherwise re-anchor
/// against a stale frame the instant the drag ends and yank the freshly
/// dragged panel back to the screen's top-right corner.
pub fn is_panel_dragging() -> bool {
    PANEL_DRAGGING.load(Ordering::Relaxed)
}

/// 面板原生拖拽：tao 的 startDragging 依赖 NSApp.currentEvent，从 JS 异步
/// invoke 到达主线程时 mousedown 可能已派发完毕（currentEvent 为 nil → 拖拽
/// 空转），或是 mouseUp（AppKit 照样开模态拖拽循环，窗口抓住点击点贴住
/// 鼠标滑行直到下一次点击，实测：点标题栏后窗体左上角对齐鼠标）。这里
/// 自己合成一个窗口坐标的 LeftMouseDown 直接喂 performWindowDragWithEvent，
/// 不依赖任何事件时序；拖完强制 orderFrontRegardless 重新上屏。
pub fn drag_panel<R: tauri::Runtime>(panel: &tauri::WebviewWindow<R>) {
    #[cfg(target_os = "macos")]
    {
        use objc2::msg_send;
        use objc2::ClassType;
        use objc2_app_kit::{NSEvent, NSEventModifierFlags, NSEventType, NSWindow};
        let Ok(raw) = panel.ns_window() else { return };
        if raw.is_null() {
            return;
        }
        let window = unsafe { &*(raw as *const NSWindow) };
        let frame = window.frame();
        // 当前鼠标位置（AppKit 屏幕坐标）换算成窗口坐标：
        // performWindowDragWithEvent 把事件的 locationInWindow 当抓取点，
        // 直接传屏幕坐标会让新原点 = 鼠标 − 鼠标 = (0, 0)，窗口瞬间跳到
        // 屏幕左下角。
        let cursor: objc2_foundation::NSPoint =
            unsafe { msg_send![NSEvent::class(), mouseLocation] };
        let location =
            objc2_foundation::NSPoint::new(cursor.x - frame.origin.x, cursor.y - frame.origin.y);
        let event = NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
            NSEventType::LeftMouseDown,
            location,
            NSEventModifierFlags::empty(),
            0.0,
            window.windowNumber(),
            None,
            0,
            1,
            1.0,
        );
        let Some(event) = event else {
            eprintln!("[panel] drag_panel: failed to synthesize mouse event");
            return;
        };
        eprintln!(
            "[panel] drag_panel: performWindowDragWithEvent at ({}, {})",
            location.x, location.y
        );
        window.performWindowDragWithEvent(&event);
        // 拖拽循环结束后强制重新上屏：非激活 NSPanel 在拖拽会话里可能
        // 被拖出合成层（is_visible 仍为 true 但肉眼不可见）。
        window.orderFrontRegardless();
        let after = window.frame();
        eprintln!(
            "[panel] drag_panel: after drag frame=({}, {}, {}x{}) alpha={:.2}",
            after.origin.x,
            after.origin.y,
            after.size.width,
            after.size.height,
            window.alphaValue(),
        );
        // 位置记忆：拖完把原点写回设置，下次显示回到这里。
        remember_panel_position(panel);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = panel;
    }
}

/// 位置记忆：把保存的原点（AppKit 点，左下原点）夹进给定工作区。尺寸用
/// 窗口当前 frame（面板宽高随内容/极简模式动态变，常量 420×560 不可靠）。
#[cfg(target_os = "macos")]
fn remembered_origin<R: tauri::Runtime>(
    panel: &tauri::WebviewWindow<R>,
    work: (f64, f64, f64, f64),
) -> Option<(f64, f64)> {
    let [sx, sy] = panel
        .app_handle()
        .try_state::<Arc<AppState>>()
        .map(|state| state.settings.read().value.panel_position)?
        .filter(|[x, y]| x.is_finite() && y.is_finite())?;
    let (work_x, work_y, work_w, work_h) = work;
    let Ok(raw) = panel.ns_window() else {
        return None;
    };
    if raw.is_null() {
        return None;
    }
    let window = unsafe { &*(raw as *const NSWindow) };
    let size = window.frame().size;
    let max_x = (work_x + work_w - size.width).max(work_x);
    let max_y = (work_y + work_h - size.height).max(work_y);
    Some((sx.clamp(work_x, max_x), sy.clamp(work_y, max_y)))
}

/// 拖拽结束后的位置写回：下一次显示面板优先回到这里（夹在当前屏幕
/// 工作区内）。persist 是小 JSON 文件，主线程同步写可接受。
#[cfg(target_os = "macos")]
pub fn remember_panel_position<R: tauri::Runtime>(panel: &tauri::WebviewWindow<R>) {
    let Some(state) = panel.app_handle().try_state::<Arc<AppState>>() else {
        return;
    };
    let Ok(raw) = panel.ns_window() else {
        return;
    };
    if raw.is_null() {
        return;
    }
    let window = unsafe { &*(raw as *const NSWindow) };
    let frame = window.frame();
    let mut settings = state.settings.read().value.clone();
    settings.panel_position = Some([frame.origin.x, frame.origin.y]);
    let mut store = state.settings.write();
    let _ = store.update(settings);
}

/// 拖动中的节流写回：Moved 事件每次鼠标移动都发，直接落盘太频繁；
/// 300ms 内最多持久化一次，拖完最后一段由拖拽结束后的补写或下次
/// 显示前的自然停留兜底（丢最后一小截位移可接受）。
#[cfg(target_os = "macos")]
pub fn remember_panel_position_throttled<R: tauri::Runtime>(panel: &tauri::WebviewWindow<R>) {
    static LAST_SAVED_MS: AtomicU64 = AtomicU64::new(0);
    let now = panel_now_ms();
    let last = LAST_SAVED_MS.load(Ordering::Relaxed);
    if last > 0 && now.saturating_sub(last) < 300 {
        return;
    }
    LAST_SAVED_MS.store(now, Ordering::Relaxed);
    remember_panel_position(panel);
}

fn panel_now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Record the panel's focus transitions from the window event handler.
pub fn set_panel_focused(focused: bool) {
    if focused {
        PANEL_HAS_BEEN_FOCUSED.store(true, Ordering::Relaxed);
        PANEL_FOCUS_LOST_AT_MS.store(0, Ordering::Relaxed);
    } else {
        PANEL_FOCUS_LOST_AT_MS.store(panel_now_ms(), Ordering::Relaxed);
    }
}

/// Whether a panel that lost focus should hide now: visible and unfocused,
/// and not yielding to a left press on the status item. During that press the
/// release's tray toggle owns the hide; hiding here first would make the
/// toggle read the panel as hidden and reopen it, flickering.
fn hides_on_focus_loss(panel_visible: bool, panel_focused: bool, tray_left_pressed: bool) -> bool {
    panel_visible && !panel_focused && !tray_left_pressed
}

/// Dismiss the panel when it loses focus, immediately: clicking anywhere else
/// hides it without a grace period. A left press on the status item is the one
/// exception: its press event is dispatched ahead of the window's focus-loss
/// event, so the flag is already set and the release's toggle hides the panel.
/// 钉住模式（settings.panelPinned）下面板常驻：失焦不收起，显隐完全由
/// 用户控制（顶栏按钮 / 托盘 toggle / ✕）。
pub fn hide_panel_on_focus_loss<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let Some(panel) = app.get_webview_window("panel") else {
        return;
    };
    let pinned = app
        .try_state::<Arc<AppState>>()
        .map(|state| state.settings.read().value.panel_pinned)
        .unwrap_or(false);
    if pinned {
        eprintln!("[panel] focus-loss ignored: pinned");
        return;
    }
    // 从未真正获得过焦点的非激活面板（主窗口紧随其后被隐藏时常见）：
    // tao 照样发 Focused(false)，这里不能把刚上屏的面板收回去。
    if !PANEL_HAS_BEEN_FOCUSED.load(Ordering::Relaxed) {
        eprintln!("[panel] focus-loss ignored: panel never became key");
        return;
    }
    // 拖拽中：performWindowDrag 阻塞主线程，失焦事件排在它后面，
    // 350ms 宽限期到时失焦事件才到达，来不及救。前端 mousedown 置
    // PANEL_DRAGGING，这里直接跳过。
    if PANEL_DRAGGING.load(Ordering::Relaxed) {
        eprintln!("[panel] focus-loss ignored: dragging");
        return;
    }
    // 失焦宽限期：拖透明度滑杆、点面板按钮都会瞬时丢焦点（WKWebView 的
    // range input 在 macOS 上启动系统拖拽会话）。宽限期内重新拿回焦点
    // 就是瞬时失焦，不收；只有真正点了别处（宽限期后仍无焦点）才收。
    let lost_at = PANEL_FOCUS_LOST_AT_MS.load(Ordering::Relaxed);
    if lost_at > 0 && panel_now_ms().saturating_sub(lost_at) < PANEL_FOCUS_LOSS_GRACE_MS {
        eprintln!("[panel] focus-loss ignored: within grace period");
        return;
    }
    PANEL_FOCUS_LOST_AT_MS.store(0, Ordering::Relaxed);
    let visible = panel.is_visible().unwrap_or(false);
    let focused = panel.is_focused().unwrap_or(false);
    eprintln!(
        "[panel] focus-loss: visible={visible} focused={focused} tray_pressed={}",
        TRAY_LEFT_PRESSED.load(Ordering::Relaxed)
    );
    if hides_on_focus_loss(visible, focused, TRAY_LEFT_PRESSED.load(Ordering::Relaxed)) {
        let _ = panel.hide();
    }
}

/// Toggle the panel window under the status item, sharing the main-window ↔
/// panel state machine with the topbar button: panel visible → hide it and
/// bring the main window back; otherwise show the panel beneath the status
/// item and hide the main window (the app keeps running in the background).
fn toggle_panel<R: tauri::Runtime>(tray: &tauri::tray::TrayIcon<R>) {
    let app = tray.app_handle();
    let Some(panel) = app.get_webview_window("panel") else {
        return;
    };
    if panel.is_visible().unwrap_or(false) {
        // 面板可见 → 收起面板，主窗口回场（与顶栏按钮同一套状态机）。
        let _ = panel.hide();
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.show();
            let _ = main.set_focus();
        }
        let _ = app.emit("panel://visibility", false);
        return;
    }
    // Re-assert the NSPanel class, level, and space behavior right before
    // showing so the panel stays above any fullscreen space.
    configure_panel(&panel);
    eprintln!("[panel] toggle_panel: was hidden, showing via tray path");
    #[cfg(target_os = "macos")]
    {
        let _ = position_panel_macos(tray, &panel);
        show_panel_macos(&panel);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = panel.show();
        let _ = panel.set_focus();
    }
    // 与顶栏按钮同一套状态机：面板上屏后隐藏主窗口，应用驻留后台。
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.hide();
    }
    let _ = app.emit("panel://visibility", true);
}

/// 从主窗口入口（顶栏按钮）唤出面板：贴在主窗口所在显示器的右上角（留
/// 边距），始终在屏幕内；取不到显示器时回落到主窗口原位置。钉住状态
/// 下面板不随失焦收起，由前端自己控制显隐。
pub fn show_panel_from_main<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let Some(panel) = app.get_webview_window("panel") else {
        return;
    };
    configure_panel(&panel);
    // 面板逻辑宽/高（与 tauri.conf.json 的 panel.width/height 保持同步）与边距。
    const PANEL_W: f64 = 420.0;
    const PANEL_H: f64 = 560.0;
    const MARGIN: f64 = 16.0;
    // 主窗口所在显示器 → 主显示器。主窗口可能刚被隐藏，current_monitor
    // 在隐藏窗口上不可靠，所以先试主窗口、再回落主显示器。
    let monitor = app
        .get_webview_window("main")
        .and_then(|main| main.current_monitor().ok())
        .flatten()
        .or_else(|| app.primary_monitor().ok().flatten());
    #[cfg(target_os = "macos")]
    {
        // NSPanel 被 class swap 后走 AppKit 坐标（左下原点），和托盘路径
        // position_panel_macos 同一套：setFrameOrigin 直接设窗口位置。
        use objc2::msg_send;
        use objc2_app_kit::NSWindow;
        let monitor_info = monitor.clone().map(|m| {
            let pos = m.position();
            let size = m.size();
            (pos.x, pos.y, size.width, size.height, m.scale_factor())
        });
        let (x, y) = match (
            app.try_state::<Arc<AppState>>()
                .and_then(|state| state.settings.read().value.panel_position),
            monitor,
        ) {
            // 位置记忆优先：夹进主窗口所在显示器（或主显示器）的范围。
            (Some([sx, sy]), Some(monitor)) => {
                let scale = monitor.scale_factor();
                let pos = monitor.position();
                let size = monitor.size();
                let work = (
                    pos.x as f64 / scale,
                    pos.y as f64 / scale,
                    size.width as f64 / scale,
                    size.height as f64 / scale,
                );
                remembered_origin(&panel, work).unwrap_or((sx, sy))
            }
            (Some([sx, sy]), None) => (sx, sy),
            (_, monitor) => match monitor {
                Some(monitor) => {
                    let scale = monitor.scale_factor();
                    let pos = monitor.position();
                    let size = monitor.size();
                    // 显示器右上角（AppKit 左下原点）：x = 右缘 - 面板宽 - 边距，
                    // y = 顶缘 - 面板高 - 边距。monitor.position/size 是物理像素，
                    // 除以 scale 换 AppKit 点。
                    let right = (pos.x as f64 + size.width as f64) / scale;
                    let top = (pos.y as f64 + size.height as f64) / scale;
                    (right - PANEL_W - MARGIN, top - PANEL_H - MARGIN)
                }
                None => (80.0, 80.0),
            },
        };
        eprintln!("[panel] show_panel_from_main: monitor={monitor_info:?} target_frame=({x}, {y})");
        let settings_state = app.try_state::<Arc<AppState>>();
        eprintln!(
            "[panel] settings: panel_opacity={:?} panel_pinned={:?}",
            settings_state
                .as_ref()
                .map(|s| s.settings.read().value.panel_opacity),
            settings_state
                .as_ref()
                .map(|s| s.settings.read().value.panel_pinned),
        );
        let Ok(raw) = panel.ns_window() else {
            let _ = panel.show();
            let _ = app.emit("panel://visibility", true);
            return;
        };
        if raw.is_null() {
            let _ = panel.show();
            let _ = app.emit("panel://visibility", true);
            return;
        }
        let window = unsafe { &*(raw as *const NSWindow) };
        // setFrameOrigin 参数是 NSPoint（左下原点）。
        unsafe {
            let point = objc2_foundation::NSPoint::new(x, y);
            let _: () = msg_send![window, setFrameOrigin:point];
            let frame = window.frame();
            eprintln!(
                "[panel] ns_window={raw:?} class={} frame=({}, {}, {}x{}) alpha={:.2} level={}",
                window.class().name().to_string_lossy(),
                frame.origin.x,
                frame.origin.y,
                frame.size.width,
                frame.size.height,
                window.alphaValue(),
                window.level(),
            );
        }
        show_panel_macos(&panel);
        eprintln!(
            "[panel] after show_panel_macos: is_visible={:?}",
            panel.is_visible()
        );
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (PANEL_W, PANEL_H);
        let _ = panel.show();
        let _ = panel.set_focus();
    }
    let _ = app.emit("panel://visibility", true);
}

/// Pure placement geometry in AppKit screen points (bottom-left origin): center
/// the panel horizontally under the status item's center and clamp it into the
/// display's work area, hanging its top edge just below the menu bar. Returns
/// the window's bottom-left origin for `setFrameOrigin`.
fn panel_origin(item_center_x: f64, item_bottom_y: f64, work: (f64, f64, f64, f64)) -> (f64, f64) {
    let (work_x, work_y, work_width, work_height) = work;
    let mut x = item_center_x - PANEL_WIDTH / 2.0;
    let max_x = (work_x + work_width - PANEL_WIDTH).max(work_x);
    x = x.clamp(work_x, max_x);
    // The work area's top edge sits just below the menu bar on normal spaces.
    // In a fullscreen space with an auto-hidden menu bar, `visibleFrame` can
    // still span the full display height, so cap the anchor at the status
    // item's bottom edge to keep the panel below the revealed menu bar.
    // When the work area is shorter than the panel, anchor its bottom to the
    // work area's bottom instead of hanging it off-screen.
    let work_top = work_y + work_height;
    let anchor_top = if item_bottom_y > work_y {
        work_top.min(item_bottom_y)
    } else {
        work_top
    };
    let max_y = work_y + (work_height - PANEL_HEIGHT).max(0.0);
    let y = (anchor_top - PANEL_TOP_GAP - PANEL_HEIGHT).clamp(work_y, max_y);
    (x, y)
}

#[cfg(target_os = "macos")]
struct TrayGeometry {
    center_x: f64,
    bottom_y: f64,
    work: (f64, f64, f64, f64),
}

/// The status item's center X, its bottom edge Y, and its display's work area,
/// all in AppKit screen points (bottom-left origin). Reading them straight from
/// AppKit keeps the placement in one coordinate space: the click event's rect
/// lives in a pre-flipped physical-pixel space whose scale a HiDPI display does
/// not line up with the monitors' top-left-origin logical bounds, which is what
/// made the panel land on the wrong display. `None` when the chain is
/// unavailable.
#[cfg(target_os = "macos")]
fn tray_appkit_geometry<R: tauri::Runtime>(
    tray: &tauri::tray::TrayIcon<R>,
) -> Option<TrayGeometry> {
    tray.with_inner_tray_icon(|inner| {
        let item = inner.ns_status_item()?;
        let mtm = MainThreadMarker::new()?;
        let button = item.button(mtm)?;
        let window = button.window()?;
        let screen = window.screen()?;
        let frame = window.frame();
        let visible = screen.visibleFrame();
        Some(TrayGeometry {
            center_x: frame.origin.x + frame.size.width / 2.0,
            bottom_y: frame.origin.y,
            work: (
                visible.origin.x,
                visible.origin.y,
                visible.size.width,
                visible.size.height,
            ),
        })
    })
    .ok()
    .flatten()
}

/// Position the panel beneath the status item on the display that owns it, in
/// AppKit coordinates end to end. Returns false when the status item's geometry
/// or the panel's window handle is unavailable, leaving the panel where it was.
#[cfg(target_os = "macos")]
fn position_panel_macos<R: tauri::Runtime>(
    tray: &tauri::tray::TrayIcon<R>,
    panel: &tauri::WebviewWindow<R>,
) -> bool {
    use objc2_foundation::NSPoint;
    let Some(geometry) = tray_appkit_geometry(tray) else {
        return false;
    };
    // 位置记忆优先：有保存过原点就夹进托盘所在屏的工作区，否则按默认
    // 挂在菜单栏图标下方。
    let (x, y) = match remembered_origin(panel, geometry.work) {
        Some(origin) => origin,
        None => panel_origin(geometry.center_x, geometry.bottom_y, geometry.work),
    };
    let Ok(raw) = panel.ns_window() else {
        return false;
    };
    if raw.is_null() {
        return false;
    }
    // NSWindow is a pointer-sized wrapper around the Objective-C object, so the
    // raw handle borrows as a reference for the window's lifetime.
    let window = unsafe { &*(raw as *const NSWindow) };
    window.setFrameOrigin(NSPoint::new(x, y));
    true
}

/// The menu bar's speed readout: one number — the active engine's decode rate
/// while it decodes, its prefill rate otherwise — in the fixed-width shape
/// [`fmt_title_rate`] gives. `None` when no engine runs or nothing is being
/// processed, which is also what makes `"speed"` fall back to the icon.
fn speed_title(state: &AppState, content: &str, snapshot: &MetricsSnapshot) -> Option<String> {
    if content == "icon" {
        return None;
    }
    let engine = {
        let config = state.config.read();
        config.active_id().or_else(|| config.default_id())?
    };
    let view = state.runtime.view(&engine)?;
    if !view.is_running() {
        return None;
    }
    let rate = decode_tps(Some(engine.as_str()), &view, snapshot).or_else(|| {
        view.throughput
            .as_ref()
            .and_then(|tp| tp.live_prefill_tps)
            .filter(|value| *value > 0.0)
    })?;
    Some(fmt_title_rate(rate))
}

/// The decode rate for one engine, in the overview's order of trust: the
/// engine's own window-measured rate first — MTPLX's `latest` value is a
/// finished request's final rate, which the overview discards — then the
/// meter's live window rate over this engine's requests, which every engine
/// reports through the gateway.
fn decode_tps(
    engine: Option<&str>,
    view: &EngineRuntimeView,
    snapshot: &MetricsSnapshot,
) -> Option<f64> {
    let throughput = view.throughput.as_ref();
    if throughput.is_some_and(|tp| tp.live_decode_measured) {
        if let Some(value) = throughput
            .and_then(|tp| tp.live_decode_tps)
            .filter(|value| *value > 0.0)
        {
            return Some(value);
        }
    }
    let total: f64 = snapshot
        .active
        .iter()
        .filter(|row| engine.is_none_or(|id| row.engine == id))
        .filter_map(|row| row.tps)
        .sum();
    (total > 0.05).then_some(total)
}

/// One menu bar readout: the overview's K abbreviation, floored so a value
/// near a tier boundary can never grow the field, then padded with an
/// invisible trailing space to exactly four characters. With the
/// monospaced-digit font that keeps every field the same width, so a reading
/// changing never moves the icons beside the status item.
fn fmt_title_rate(value: f64) -> String {
    let core = if value >= 10_000_000.0 {
        format!("{:.0}M", (value / 1_000_000.0).floor())
    } else if value >= 1_000_000.0 {
        format!("{:.1}M", (value / 100_000.0).floor() / 10.0)
    } else if value >= 10_000.0 {
        format!("{:.0}K", (value / 1_000.0).floor())
    } else if value >= 1_000.0 {
        format!("{:.1}K", (value / 100.0).floor() / 10.0)
    } else if value >= 100.0 {
        format!("{:.0}", value.floor())
    } else if value >= 10.0 {
        format!("{:.1}", (value * 10.0).floor() / 10.0)
    } else {
        format!("{:.2}", (value * 100.0).floor() / 100.0)
    };
    if core.len() == 3 {
        format!("{core} ")
    } else {
        core
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::runtime::EngineThroughput;
    use crate::metrics::ActiveProgress;

    #[test]
    fn decode_falls_back_to_the_meter_when_the_engine_does_not_measure() {
        let mut view = EngineRuntimeView {
            throughput: Some(EngineThroughput {
                live_decode_tps: Some(42.5),
                // MTPLX shape: a finished request's final rate, not a live one.
                live_decode_measured: false,
                ..Default::default()
            }),
            ..Default::default()
        };
        let mut snapshot = MetricsSnapshot {
            recent: Vec::new(),
            samples: Vec::new(),
            active: Vec::new(),
            usage: Default::default(),
            live_tps: 0.0,
        };
        snapshot.active.push(ActiveProgress {
            id: "r1".into(),
            model: "m".into(),
            engine: "splash".into(),
            protocol: "openai".into(),
            thread_id: None,
            started_at: 0.0,
            engine_phase: None,
            tokens: 0,
            elapsed: 0.0,
            first_token_seconds: None,
            tps: Some(131.0),
            prompt_tokens: None,
            prompt_estimated: false,
            prompt_processed: None,
            cancellable: false,
        });
        assert_eq!(decode_tps(None, &view, &snapshot), Some(131.0));
        assert_eq!(decode_tps(Some("mtplx"), &view, &snapshot), None);
        view.throughput.as_mut().unwrap().live_decode_measured = true;
        assert_eq!(decode_tps(None, &view, &snapshot), Some(42.5));
    }

    #[test]
    fn title_rate_is_a_fixed_four_character_field() {
        assert_eq!(fmt_title_rate(4400.0), "4.4K");
        assert_eq!(fmt_title_rate(12_345.0), "12K ");
        assert_eq!(fmt_title_rate(288.0), "288 ");
        assert_eq!(fmt_title_rate(42.56), "42.5");
        assert_eq!(fmt_title_rate(9.75), "9.75");
        assert_eq!(fmt_title_rate(999_999.0), "999K");
        assert_eq!(fmt_title_rate(4_400_000.0), "4.4M");
        assert_eq!(fmt_title_rate(12_345_678.0), "12M ");
        // The width invariant: every field measures exactly four characters,
        // so the title never changes the status item's width.
        for value in [
            0.01,
            9.99,
            10.0,
            99.9,
            100.0,
            999.0,
            1_000.0,
            9_999.0,
            10_000.0,
            999_999.0,
            1_000_000.0,
            9_999_999.0,
            12_345_678.0,
        ] {
            assert_eq!(fmt_title_rate(value).chars().count(), 4, "value {value}");
        }
    }

    #[test]
    fn focus_loss_hides_now_except_while_the_status_item_is_pressed() {
        // Clicking anywhere else hides the panel immediately.
        assert!(hides_on_focus_loss(true, false, false));
        // A left press on the status item takes key first; its release toggle
        // owns the hide, so the focus-loss handler must leave the panel alone.
        assert!(!hides_on_focus_loss(true, false, true));
        // Already hidden or still focused: nothing to hide.
        assert!(!hides_on_focus_loss(false, false, false));
        assert!(!hides_on_focus_loss(true, true, false));
    }

    #[test]
    fn panel_origin_centers_under_the_item_and_clamps_into_the_work_area() {
        // AppKit screen points, bottom-left origin. A 1512x945 display with a
        // 24pt menu bar and no Dock: visible frame origin (0, 0), size
        // (1512, 921), so the work area's top edge is at y = 921.
        let work = (0.0, 0.0, 1512.0, 921.0);
        // An item near the right edge right-aligns the panel inside the work
        // area instead of hanging it off the screen.
        let (x, y) = panel_origin(1400.0, 921.0, work);
        assert!((x - (1512.0 - PANEL_WIDTH)).abs() < 1e-9);
        assert!((y - (921.0 - PANEL_TOP_GAP - PANEL_HEIGHT)).abs() < 1e-9);
        // An item near the left edge left-aligns it to the work area's edge.
        let (x_left, _) = panel_origin(100.0, 921.0, work);
        assert!((x_left - 0.0).abs() < 1e-9);
        // An item in the middle centers the panel directly under it.
        let (x_mid, _) = panel_origin(756.0, 921.0, work);
        assert!((x_mid - (756.0 - PANEL_WIDTH / 2.0)).abs() < 1e-9);
        // A fullscreen space with an auto-hidden menu bar can report a visible
        // frame covering the whole display; anchor below the revealed status
        // item instead of overlapping the menu bar.
        let (_, y_fullscreen) = panel_origin(1400.0, 921.0, (0.0, 0.0, 1512.0, 945.0));
        assert!((y_fullscreen - (921.0 - PANEL_TOP_GAP - PANEL_HEIGHT)).abs() < 1e-9);
        // If the reported status item bottom is not above the work area origin,
        // fall back to the work area's top edge.
        let (_, y_fallback) = panel_origin(756.0, 0.0, work);
        assert!((y_fallback - (921.0 - PANEL_TOP_GAP - PANEL_HEIGHT)).abs() < 1e-9);
        // A work area shorter than the panel anchors its bottom to the work
        // area's bottom instead of pushing it off-screen.
        let (_, y_short) = panel_origin(756.0, 300.0, (0.0, 0.0, 1512.0, 300.0));
        assert!((y_short - 0.0).abs() < 1e-9);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn tray_panel_class_matches_nspanel_layout() {
        use objc2::ClassType;
        assert_eq!(
            NSPanel::class().instance_size(),
            NSWindow::class().instance_size()
        );
        assert_eq!(
            MimiTrayPanel::class().instance_size(),
            NSPanel::class().instance_size()
        );
    }
}
