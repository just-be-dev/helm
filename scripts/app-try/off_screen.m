// Loaded into the app by `mise run app:try` (DYLD_INSERT_LIBRARIES): the app runs as it is, with its real windows,
// AppKit event queue and Metal drawing, but nothing of it reaches the user. No window is ever handed to the window
// server to show, activation stays in this process, and the pointer, the clipboard, menus and dialogs are stand-ins.
//
// What a user would do comes in as one JSON object a line on fd 3; answers and what the app asked of macOS go out on
// fd 4. scripts/app-try/driver.ts is the other end.
#import <AppKit/AppKit.h>
#import <Metal/Metal.h>
#import <QuartzCore/QuartzCore.h>
#import <objc/runtime.h>

typedef NSDictionary<NSString *, id> *Dict;

#pragma mark - talking to the driver

static void say(Dict d) {
    NSData *j = [NSJSONSerialization dataWithJSONObject:d options:0 error:nil];
    @synchronized(NSApplication.class) {
        dprintf(4, "%.*s\n", (int)j.length, (const char *)j.bytes);
    }
}
static void event(NSString *what) { say(@{@"event" : what}); }

static void swap_in(Class c, SEL s, id block) {
    Method m = class_getInstanceMethod(c, s);
    if (!m) { event([NSString stringWithFormat:@"fault: this macOS has no %@", NSStringFromSelector(s)]); _exit(8); }
    class_replaceMethod(c, s, imp_implementationWithBlock(block), method_getTypeEncoding(m));
}
static void swap_class(Class c, SEL s, id block) { swap_in(object_getClass(c), s, block); }

#pragma mark - windows that are shown in name only

static BOOL app_active, app_hidden;
static __weak NSWindow *key_window;
static NSPoint pointer;
static NSEventModifierFlags held;
/// The window of the last press wasn't the key one of the active app.
static BOOL behind;
/// Where in its window the wheel turns: a wheel event made here comes out of the queue without a place of its own.
static NSPoint wheel_at;
static char SHOWN, MINI;

static BOOL flag(NSWindow *w, char *k) { return [objc_getAssociatedObject(w, k) boolValue]; }
static void set_flag(NSWindow *w, char *k, BOOL v) { objc_setAssociatedObject(w, k, @(v), OBJC_ASSOCIATION_RETAIN); }
static BOOL seen(NSWindow *w) { return flag(w, &SHOWN) && !flag(w, &MINI) && !app_hidden; }
static void tell(NSNotificationName n, id o) { [NSNotificationCenter.defaultCenter postNotificationName:n object:o]; }

static void make_key(NSWindow *w) {
    if (w && !w.canBecomeKeyWindow) return;
    NSWindow *old = key_window;
    if (old == w) return;
    key_window = w;
    if (!app_active) return;
    if (old) [old resignKeyWindow];
    if (w) [w becomeKeyWindow];
}
static void set_active(BOOL on) {
    if (app_active == on) return;
    if (on) app_hidden = NO;
    tell(on ? NSApplicationWillBecomeActiveNotification : NSApplicationWillResignActiveNotification, NSApp);
    NSWindow *k = key_window;
    if (!on && k) [k resignKeyWindow];
    app_active = on;
    tell(on ? NSApplicationDidBecomeActiveNotification : NSApplicationDidResignActiveNotification, NSApp);
    if (on && k) [k becomeKeyWindow];
}
static void show(NSWindow *w, BOOL key) {
    if (!flag(w, &SHOWN)) event([NSString stringWithFormat:@"window shown: %@", w.title]);
    set_flag(w, &SHOWN, YES);
    if (key) make_key(w);
    tell(NSWindowDidChangeOcclusionStateNotification, w);
}
static void hide(NSWindow *w) {
    if (flag(w, &SHOWN)) event([NSString stringWithFormat:@"window hidden: %@", w.title]);
    set_flag(w, &SHOWN, NO);
    if (key_window == w) {
        make_key(nil);
        key_window = nil;
    }
    tell(NSWindowDidChangeOcclusionStateNotification, w);
}
static void forward(void) {
    event(@"the app came to the front");
    set_active(YES);
}
static void minimise(NSWindow *w, BOOL on) {
    if (flag(w, &MINI) == on) return;
    event([NSString stringWithFormat:@"window %@: %@", on ? @"minimised" : @"restored", w.title]);
    tell(on ? NSWindowWillMiniaturizeNotification : NSWindowDidDeminiaturizeNotification, w);
    set_flag(w, &MINI, on);
    if (on) {
        if (key_window == w) make_key(nil);
        tell(NSWindowDidMiniaturizeNotification, w);
    } else {
        make_key(w);
    }
    tell(NSWindowDidChangeOcclusionStateNotification, w);
}

static void windows_in_name_only(void) {
    Class A = NSApplication.class, W = NSWindow.class;
    Method pm = class_getInstanceMethod(A, @selector(setActivationPolicy:));
    BOOL (*policy)(id, SEL, NSInteger) = (void *)method_getImplementation(pm);
    // Prohibited: no Dock icon, no menu bar, and macOS never makes it the active app.
    swap_in(A, @selector(setActivationPolicy:), ^BOOL(id s, NSInteger p) { return policy(s, @selector(setActivationPolicy:), NSApplicationActivationPolicyProhibited); });
    swap_in(A, @selector(activateIgnoringOtherApps:), ^(id s, BOOL b) { forward(); });
    swap_in(A, @selector(activate), ^(id s) { forward(); });
    swap_in(NSRunningApplication.class, @selector(activateWithOptions:), ^BOOL(id s, NSUInteger o) { event(@"another app was asked to come to the front"); return YES; });
    swap_in(A, @selector(isActive), ^BOOL(id s) { return app_active; });
    swap_in(A, @selector(isHidden), ^BOOL(id s) { return app_hidden; });
    swap_in(A, @selector(hide:), ^(id s, id x) { event(@"the app was hidden"); set_active(NO); app_hidden = YES; });
    swap_in(A, @selector(unhide:), ^(id s, id x) { app_hidden = NO; });
    swap_in(A, @selector(hideOtherApplications:), ^(id s, id x) { event(@"asked to hide the other apps"); });
    swap_in(A, @selector(unhideAllApplications:), ^(id s, id x) { event(@"asked to show all apps"); });
    swap_in(A, @selector(keyWindow), ^NSWindow *(id s) { return app_active ? key_window : nil; });
    swap_in(A, @selector(mainWindow), ^NSWindow *(id s) { NSWindow *k = key_window; return app_active && k.canBecomeMainWindow ? k : nil; });
    swap_in(A, @selector(requestUserAttention:), ^NSInteger(id s, NSUInteger t) { event(@"the Dock icon was asked to bounce"); return 0; });
    swap_in(A, @selector(orderFrontStandardAboutPanel:), ^(id s, id x) { event(@"the About panel was opened"); });

    swap_in(W, @selector(orderFrontRegardless), ^(NSWindow *w) { show(w, NO); });
    swap_in(W, @selector(makeKeyAndOrderFront:), ^(NSWindow *w, id x) { show(w, YES); });
    swap_in(W, @selector(orderFront:), ^(NSWindow *w, id x) { show(w, NO); });
    swap_in(W, @selector(orderBack:), ^(NSWindow *w, id x) { show(w, NO); });
    swap_in(W, @selector(orderOut:), ^(NSWindow *w, id x) { hide(w); });
    swap_in(W, @selector(orderWindow:relativeTo:), ^(NSWindow *w, NSInteger m, NSInteger r) { if (m) show(w, NO); else hide(w); });
    swap_in(W, @selector(makeKeyWindow), ^(NSWindow *w) { make_key(w); });
    swap_in(W, @selector(isKeyWindow), ^BOOL(NSWindow *w) { return app_active && key_window == w; });
    swap_in(W, @selector(isMainWindow), ^BOOL(NSWindow *w) { return app_active && key_window == w && w.canBecomeMainWindow; });
    swap_in(W, @selector(isVisible), ^BOOL(NSWindow *w) { return seen(w); });
    swap_in(W, @selector(occlusionState), ^NSUInteger(NSWindow *w) { return seen(w) ? NSWindowOcclusionStateVisible : 0; });
    swap_in(W, @selector(isMiniaturized), ^BOOL(NSWindow *w) { return flag(w, &MINI); });
    swap_in(W, @selector(miniaturize:), ^(NSWindow *w, id x) { minimise(w, YES); });
    swap_in(W, @selector(performMiniaturize:), ^(NSWindow *w, id x) { minimise(w, YES); });
    swap_in(W, @selector(deminiaturize:), ^(NSWindow *w, id x) { minimise(w, NO); });
    swap_in(W, @selector(performWindowDragWithEvent:), ^(NSWindow *w, NSEvent *e) { event(@"the window was taken hold of to move it (left out)"); });
    swap_in(W, @selector(toggleFullScreen:), ^(NSWindow *w, id x) { event(@"asked for full screen (left out)"); });
    // AppKit drops a press on a window that macOS doesn't show; this hands it to the view AppKit would have chosen.
    Method sm = class_getInstanceMethod(W, @selector(sendEvent:));
    void (*send)(id, SEL, NSEvent *) = (void *)method_getImplementation(sm);
    swap_in(W, @selector(sendEvent:), ^(NSWindow *w, NSEvent *e) {
        // A window that isn't in front only takes a press when its view says so; macOS uses the others up on bringing it forward.
        BOOL left = e.type == NSEventTypeLeftMouseDown;
        if (!left && e.type != NSEventTypeRightMouseDown) { send(w, @selector(sendEvent:), e); return; }
        NSView *frame = w.contentView.superview ?: w.contentView;
        NSView *v = [frame hitTest:[frame.superview ?: frame convertPoint:e.locationInWindow fromView:nil]];
        if (left && behind && ![v acceptsFirstMouse:e]) return;
        if (left && [v isKindOfClass:NSButton.class]) { [(NSButton *)v performClick:nil]; return; }
        if (left && v.acceptsFirstResponder) [w makeFirstResponder:v];
        if (left) [v mouseDown:e];
        else [v rightMouseDown:e];
    });
    swap_in(W, @selector(backingScaleFactor), ^CGFloat(NSWindow *w) { return 2; });
    for (NSString *n in @[ @"orderFrontRegardless", @"makeKeyAndOrderFront:", @"orderFront:", @"orderWindow:relativeTo:", @"isVisible" ]) {
        SEL q = NSSelectorFromString(n);
        if (class_getMethodImplementation(NSPanel.class, q) != class_getMethodImplementation(W, q)) { event([NSString stringWithFormat:@"fault: NSPanel has its own %@", n]); _exit(8); }
    }
}

/// The last fence: should macOS list a window of this process as on the screen, the process ends.
static void watch_the_screen(void) {
    [NSThread detachNewThreadWithBlock:^{
        int me = getpid();
        for (;;) {
            @autoreleasepool {
                NSArray *l = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly, kCGNullWindowID));
                for (NSDictionary *d in l) {
                    if ([d[(id)kCGWindowOwnerPID] intValue] != me) continue;
                    event([NSString stringWithFormat:@"fault: a window reached the screen, stopped: %@", d[(id)kCGWindowBounds]]);
                    _exit(9);
                }
            }
            usleep(20000);
        }
    }];
}

#pragma mark - the rest of the Mac

static NSPasteboard *board;

static void stand_ins(void) {
    board = [NSPasteboard pasteboardWithUniqueName];
    swap_class(NSPasteboard.class, @selector(generalPasteboard), ^NSPasteboard *(id s) { return board; });
    swap_class(NSEvent.class, @selector(mouseLocation), ^NSPoint(id s) { return pointer; });
    swap_class(NSEvent.class, @selector(modifierFlags), ^NSUInteger(id s) { return held; });
    Method lm = class_getInstanceMethod(NSEvent.class, @selector(locationInWindow));
    NSPoint (*located)(id, SEL) = (void *)method_getImplementation(lm);
    swap_in(NSEvent.class, @selector(locationInWindow), ^NSPoint(NSEvent *e) { return e.type == NSEventTypeScrollWheel ? wheel_at : located(e, @selector(locationInWindow)); });
    for (NSString *n in @[ @"set", @"push", @"pop" ]) swap_in(NSCursor.class, NSSelectorFromString(n), ^(id s) {});
    for (NSString *n in @[ @"hide", @"unhide", @"pop" ]) swap_class(NSCursor.class, NSSelectorFromString(n), ^(id s) {});
    swap_class(NSCursor.class, @selector(setHiddenUntilMouseMoves:), ^(id s, BOOL b) {});
    swap_in(NSMenu.class, @selector(popUpMenuPositioningItem:atLocation:inView:), ^BOOL(NSMenu *m, id i, NSPoint p, id v) { event([NSString stringWithFormat:@"a macOS menu opened: %@", [[m.itemArray valueForKey:@"title"] componentsJoinedByString:@" | "]]); return NO; });
    swap_class(NSMenu.class, @selector(popUpContextMenu:withEvent:forView:), ^(id s, NSMenu *m, id e, id v) { event([NSString stringWithFormat:@"a macOS menu opened: %@", [[m.itemArray valueForKey:@"title"] componentsJoinedByString:@" | "]]); });
    NSInteger (^cancel)(id) = ^NSInteger(id s) { event([NSString stringWithFormat:@"a macOS dialog opened and was cancelled: %@", [s className]]); return NSModalResponseCancel; };
    swap_in(NSSavePanel.class, @selector(runModal), cancel);
    swap_in(NSOpenPanel.class, @selector(runModal), cancel);
    swap_in(NSAlert.class, @selector(runModal), cancel);
    swap_in(NSApplication.class, @selector(runModalForWindow:), ^NSInteger(id s, id w) { return cancel(w); });
    swap_in(NSSharingServicePicker.class, @selector(showRelativeToRect:ofView:preferredEdge:), ^(id s, NSRect r, id v, NSUInteger e) { event(@"the share menu opened"); });
    swap_in(NSWorkspace.class, @selector(openURL:), ^BOOL(id s, NSURL *u) { event([NSString stringWithFormat:@"asked macOS to open %@", u.absoluteString]); return YES; });
    swap_in(NSWorkspace.class, @selector(activateFileViewerSelectingURLs:), ^(id s, NSArray *u) { event([NSString stringWithFormat:@"asked Finder to show %@", [u.firstObject path]]); });
}

#pragma mark - drawing without a screen

/// The display link of a window that isn't on a screen never fires.
@interface TryLink : NSObject
@property(nonatomic) BOOL paused;
@property(nonatomic) CAFrameRateRange preferredFrameRateRange;
@property(nonatomic) CFTimeInterval timestamp, targetTimestamp, duration;
@property(nonatomic, weak) id target;
@property(nonatomic) SEL action;
@property(nonatomic, strong) NSTimer *timer;
@end
@implementation TryLink
- (void)addToRunLoop:(NSRunLoop *)loop forMode:(NSRunLoopMode)mode {
    __weak TryLink *me = self;
    self.duration = 1.0 / 60;
    self.timer = [NSTimer timerWithTimeInterval:self.duration repeats:YES block:^(NSTimer *t) {
        TryLink *l = me;
        if (!l) { [t invalidate]; return; }
        if (l.paused) return;
        l.timestamp = CACurrentMediaTime();
        l.targetTimestamp = l.timestamp + l.duration;
        id to = l.target;
        if (to) ((void (*)(id, SEL, id))[to methodForSelector:l.action])(to, l.action, l);
    }];
    [loop addTimer:self.timer forMode:mode];
}
- (void)removeFromRunLoop:(NSRunLoop *)loop forMode:(NSRunLoopMode)mode { [self invalidate]; }
- (void)invalidate { [self.timer invalidate]; self.timer = nil; }
@end

/// A frame the app draws into: a plain texture, kept as the layer's picture once the GPU is done with it.
@interface TryDrawable : NSObject <CAMetalDrawable>
@property(nonatomic, strong) id<MTLTexture> texture;
@property(nonatomic, strong) CAMetalLayer *layer;
@property(nonatomic) NSUInteger drawableID;
@property(nonatomic) CFTimeInterval presentedTime;
@end
static char PICTURE;
static _Atomic uint64_t frames;
static _Atomic double last_frame;
@implementation TryDrawable
- (void)present {
    // A finished frame that was asked for before the shown one doesn't replace it.
    @synchronized(self.layer) {
        TryDrawable *now = objc_getAssociatedObject(self.layer, &PICTURE);
        if (!now || now.drawableID < self.drawableID) objc_setAssociatedObject(self.layer, &PICTURE, self, OBJC_ASSOCIATION_RETAIN);
    }
    frames++;
    last_frame = CACurrentMediaTime();
}
- (void)presentAtTime:(CFTimeInterval)t { [self present]; }
- (void)presentAfterMinimumDuration:(CFTimeInterval)d { [self present]; }
- (void)addPresentedHandler:(MTLDrawablePresentedHandler)h {}
@end

static void draw_without_a_screen(void) {
    swap_in(NSWindow.class, @selector(displayLinkWithTarget:selector:), ^id(id s, id target, SEL action) {
        TryLink *l = [TryLink new];
        l.target = target;
        l.action = action;
        return l;
    });
    static _Atomic uint64_t ids;
    swap_in(CAMetalLayer.class, @selector(nextDrawable), ^id(CAMetalLayer *l) {
        if (l.drawableSize.width < 1 || l.drawableSize.height < 1) return nil;
        MTLTextureDescriptor *d = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:l.pixelFormat width:l.drawableSize.width height:l.drawableSize.height mipmapped:NO];
        d.usage = MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead | MTLTextureUsageShaderWrite;
        d.storageMode = MTLStorageModeShared;
        TryDrawable *t = [TryDrawable new];
        t.texture = [l.device newTextureWithDescriptor:d];
        t.layer = l;
        t.drawableID = ++ids;
        return t;
    });
    Class buffer = object_getClass([[MTLCreateSystemDefaultDevice() newCommandQueue] commandBuffer]);
    swap_in(buffer, @selector(presentDrawable:), ^(id<MTLCommandBuffer> b, id<MTLDrawable> d) { [b addCompletedHandler:^(id<MTLCommandBuffer> done) { [d present]; }]; });
}

static CAMetalLayer *drawn_layer(NSView *v) {
    if ([v.layer isKindOfClass:CAMetalLayer.class] && objc_getAssociatedObject(v.layer, &PICTURE)) return (CAMetalLayer *)v.layer;
    for (NSView *s in v.subviews) { CAMetalLayer *l = drawn_layer(s); if (l) return l; }
    return nil;
}

static NSString *save(NSWindow *w, NSString *file) {
    CAMetalLayer *l = drawn_layer(w.contentView);
    TryDrawable *d = nil;
    if (l) @synchronized(l) { d = objc_getAssociatedObject(l, &PICTURE); }
    if (!d) return @"the window has drawn nothing";
    id<MTLTexture> t = d.texture;
    if (t.pixelFormat != MTLPixelFormatBGRA8Unorm && t.pixelFormat != MTLPixelFormatBGRA8Unorm_sRGB) return [NSString stringWithFormat:@"pixel format %lu isn't one it can save", (unsigned long)t.pixelFormat];
    NSUInteger row = t.width * 4;
    NSMutableData *px = [NSMutableData dataWithLength:row * t.height];
    [t getBytes:px.mutableBytes bytesPerRow:row fromRegion:MTLRegionMake2D(0, 0, t.width, t.height) mipmapLevel:0];
    CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGContextRef c = CGBitmapContextCreate(px.mutableBytes, t.width, t.height, 8, row, space, (CGBitmapInfo)kCGImageAlphaPremultipliedFirst | kCGBitmapByteOrder32Little);
    CGImageRef img = CGBitmapContextCreateImage(c);
    BOOL ok = [[[[NSBitmapImageRep alloc] initWithCGImage:img] representationUsingType:NSBitmapImageFileTypePNG properties:@{}] writeToFile:file atomically:NO];
    CGImageRelease(img); CGContextRelease(c); CGColorSpaceRelease(space);
    return ok ? nil : @"the picture couldn't be written";
}

#pragma mark - what a user does

static NSWindow *window_of(Dict c) {
    NSInteger n = [c[@"win"] integerValue];
    for (NSWindow *w in NSApp.windows) if (w.windowNumber == n) return w;
    return nil;
}

/// `x`, `y` from the content's top left, as the elements have them, to where AppKit wants them.
static NSPoint place(NSWindow *w, Dict c) {
    NSPoint p = NSMakePoint([c[@"x"] doubleValue], w.contentView.frame.size.height - [c[@"y"] doubleValue]);
    pointer = [w convertPointToScreen:p];
    return p;
}

static void add_elements(NSArray *kids, NSWindow *w, NSUInteger depth, NSMutableArray *out) {
    for (id<NSAccessibility> e in kids) {
        NSRect r = [w convertRectFromScreen:[e accessibilityFrame]];
        id value = [e accessibilityValue];
        [out addObject:@{
            @"win" : @(w.windowNumber), @"depth" : @(depth), @"role" : [e accessibilityRole] ?: @"", @"label" : [e accessibilityLabel] ?: [e accessibilityTitle] ?: @"",
            @"value" : [value isKindOfClass:NSString.class] ? value : value ? [value description] : @"",
            @"x" : @(r.origin.x), @"y" : @(w.contentView.frame.size.height - NSMaxY(r)), @"w" : @(r.size.width), @"h" : @(r.size.height),
            @"enabled" : @([e isAccessibilityEnabled]), @"selected" : @([e isAccessibilitySelected]), @"expanded" : @([e isAccessibilityExpanded]), @"focused" : @([e isAccessibilityFocused])
        }];
        add_elements([e accessibilityChildren], w, depth + 1, out);
    }
}
static NSArray *roots(NSView *v) {
    NSArray *k = [v.className isEqual:@"UiMetalView"] ? [v accessibilityChildren] : @[];
    for (NSView *s in v.subviews) k = [k arrayByAddingObjectsFromArray:roots(s)];
    return k;
}

static Dict look(void) {
    NSMutableArray *ws = [NSMutableArray array], *es = [NSMutableArray array];
    for (NSWindow *w in NSApp.windows) {
        if (![w.contentView isKindOfClass:NSView.class] || !w.title.length) continue;
        NSRect f = w.frame, in = w.contentView.frame;
        [ws addObject:@{
            @"id" : @(w.windowNumber), @"title" : w.title, @"x" : @(f.origin.x), @"y" : @(f.origin.y), @"w" : @(in.size.width), @"h" : @(in.size.height), @"level" : @(w.level),
            @"seen" : @(seen(w)), @"minimised" : @(flag(w, &MINI)), @"key" : @(w.isKeyWindow), @"through" : @(w.ignoresMouseEvents)
        }];
        if (seen(w)) add_elements(roots(w.contentView), w, 0, es);
    }
    return @{@"windows" : ws, @"elements" : es, @"active" : @(app_active)};
}

static void post(NSEvent *e) { [NSApp postEvent:e atStart:NO]; }

static NSString *mouse(Dict c) {
    NSWindow *w = window_of(c);
    if (!w || !seen(w)) return @"the window isn't there to be clicked";
    if (w.ignoresMouseEvents) return @"the window lets the pointer through";
    NSPoint p = place(w, c);
    NSString *what = c[@"what"];
    BOOL right = [c[@"button"] isEqual:@"right"], down = [what isEqual:@"down"];
    NSEventType t = [what isEqual:@"move"] ? NSEventTypeMouseMoved
        : [what isEqual:@"drag"] ? (right ? NSEventTypeRightMouseDragged : NSEventTypeLeftMouseDragged)
        : down ? (right ? NSEventTypeRightMouseDown : NSEventTypeLeftMouseDown)
        : (right ? NSEventTypeRightMouseUp : NSEventTypeLeftMouseUp);
    if (down) behind = !(app_active && key_window == w);
    // What the window server does before the app hears of a press.
    if (down && !right && !(w.styleMask & NSWindowStyleMaskNonactivatingPanel)) {
        make_key(w);
        set_active(YES);
    }
    held = [c[@"mods"] unsignedIntegerValue];
    static NSInteger number;
    if (down) number++;
    post([NSEvent mouseEventWithType:t location:p modifierFlags:held timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:w.windowNumber context:nil eventNumber:number clickCount:[c[@"clicks"] integerValue] pressure:down ? 1 : 0]);
    return nil;
}

static NSString *wheel(Dict c) {
    NSWindow *w = window_of(c);
    if (!w || !seen(w)) return @"the window isn't there to be scrolled";
    wheel_at = place(w, c);
    CGEventRef g = CGEventCreateScrollWheelEvent(NULL, kCGScrollEventUnitPixel, 2, [c[@"dy"] intValue], [c[@"dx"] intValue]);
    CGEventSetLocation(g, CGPointMake(pointer.x, NSMaxY(NSScreen.screens.firstObject.frame) - pointer.y));
    CGEventSetIntegerValueField(g, 91, w.windowNumber);
    CGEventSetIntegerValueField(g, 92, w.windowNumber);
    CGEventSetIntegerValueField(g, 51, w.windowNumber);
    NSEvent *e = [NSEvent eventWithCGEvent:g];
    CFRelease(g);
    if (e.window != w) return @"macOS didn't tie the wheel to the window";
    post(e);
    return nil;
}

static NSString *key(Dict c) {
    NSWindow *w = NSApp.keyWindow;
    if (!w) return @"no window of the app has the keyboard";
    held = [c[@"mods"] unsignedIntegerValue];
    for (NSNumber *t in @[ @(NSEventTypeKeyDown), @(NSEventTypeKeyUp) ])
        post([NSEvent keyEventWithType:t.unsignedIntegerValue location:NSZeroPoint modifierFlags:held timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:w.windowNumber context:nil characters:c[@"chars"] charactersIgnoringModifiers:c[@"plain"] isARepeat:NO keyCode:[c[@"code"] unsignedShortValue]]);
    return nil;
}

static NSString *window(Dict c) {
    NSString *what = c[@"what"];
    if ([what isEqual:@"background"]) { set_active(NO); return nil; }
    if ([what isEqual:@"dock"]) {
        BOOL any = NO;
        for (NSWindow *w in NSApp.windows) any |= seen(w);
        app_hidden = NO;
        BOOL go = [NSApp.delegate respondsToSelector:@selector(applicationShouldHandleReopen:hasVisibleWindows:)] ? [NSApp.delegate applicationShouldHandleReopen:NSApp hasVisibleWindows:any] : YES;
        set_active(YES);
        // AppKit's own answer to a click on the Dock icon.
        if (go && !any) for (NSWindow *w in NSApp.windows) if (flag(w, &MINI)) { minimise(w, NO); break; }
        return nil;
    }
    NSWindow *w = window_of(c);
    if (!w) return @"the window is gone";
    if ([what isEqual:@"minimise"]) { if (!seen(w)) return @"the window isn't there"; minimise(w, YES); return nil; }
    if ([what isEqual:@"restore"]) { if (!flag(w, &MINI)) return @"the window isn't minimised"; minimise(w, NO); set_active(YES); return nil; }
    if ([what isEqual:@"close"]) { if (!seen(w)) return @"the window isn't there"; if ([w.delegate windowShouldClose:w]) hide(w); return nil; }
    return @"no such thing to do";
}

/// The pointer's shape where it is: the last of the cursor rectangles that hold it, as the app's views give them now.
static NSString *shape;
static void ask_cursor(NSView *v) {
    if (v.isHidden) return;
    [v resetCursorRects];
    for (NSView *k in v.subviews) ask_cursor(k);
}
static void watch_cursor(void) {
    swap_in(NSView.class, @selector(addCursorRect:cursor:), ^(NSView *v, NSRect r, NSCursor *c) {
        if (!NSPointInRect([v convertPoint:[v.window convertPointFromScreen:pointer] fromView:nil], r)) return;
        shape = c == NSCursor.pointingHandCursor ? @"hand" : c == NSCursor.IBeamCursor ? @"text" : c == NSCursor.arrowCursor ? @"arrow" : @"other";
    });
}
static NSString *cursor(NSWindow *w) {
    shape = @"arrow";
    ask_cursor(w.contentView);
    return shape;
}

static void obey(Dict c) {
    NSString *op = c[@"op"], *wrong = nil;
    NSMutableDictionary *out = [@{@"id" : c[@"id"]} mutableCopy];
    if ([op isEqual:@"look"]) [out addEntriesFromDictionary:look()];
    else if ([op isEqual:@"frames"]) { out[@"frames"] = @(frames); out[@"since"] = @((CACurrentMediaTime() - last_frame) * 1000); }
    else if ([op isEqual:@"mouse"]) wrong = mouse(c);
    else if ([op isEqual:@"wheel"]) wrong = wheel(c);
    else if ([op isEqual:@"key"]) wrong = key(c);
    else if ([op isEqual:@"window"]) wrong = window(c);
    else if ([op isEqual:@"save"]) { NSWindow *w = window_of(c); wrong = w ? save(w, c[@"file"]) : @"the window is gone"; }
    else if ([op isEqual:@"clipboard"]) out[@"text"] = [board stringForType:NSPasteboardTypeString] ?: @"";
    else if ([op isEqual:@"cursor"]) { NSWindow *w = window_of(c) ?: key_window; if (w) out[@"text"] = cursor(w); else wrong = @"no window is in front"; }
    else wrong = @"no such op";
    if (wrong) out[@"wrong"] = wrong;
    say(out);
}

__attribute__((constructor)) static void go(void) {
    @autoreleasepool {
        // The programs the app starts are left alone.
        unsetenv("DYLD_INSERT_LIBRARIES");
        windows_in_name_only();
        stand_ins();
        watch_cursor();
        draw_without_a_screen();
        watch_the_screen();
        [NSThread detachNewThreadWithBlock:^{
            FILE *in = fdopen(3, "r");
            char *line = NULL;
            size_t room = 0;
            while (in && getline(&line, &room, in) > 0) {
                NSData *j = [NSData dataWithBytes:line length:strlen(line)];
                Dict c = [NSJSONSerialization JSONObjectWithData:j options:0 error:nil];
                if (c) dispatch_async(dispatch_get_main_queue(), ^{ obey(c); });
            }
            // The driver is gone, so the app goes too.
            [board releaseGlobally];
            _exit(0);
        }];
        event(@"ready");
    }
}
