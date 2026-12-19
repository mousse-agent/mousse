# Sends one synthetic X11 click (enter, motion, press, release) to the one window named, at a point inside it, with
# XSendEvent: it reaches only that window, never the pointer or any other client. The window must belong to the
# process named (its _NET_WM_PID); anything else is refused before an event is sent. Usage: xclick.py <window> <pid> <x> <y>
import ctypes, sys, time

x = ctypes.cdll.LoadLibrary('libX11.so.6')
x.XOpenDisplay.restype = ctypes.c_void_p
x.XInternAtom.restype = ctypes.c_ulong
x.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
x.XGetWindowProperty.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_long, ctypes.c_long, ctypes.c_int,
                                 ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_int),
                                 ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_void_p)]
x.XDefaultRootWindow.restype = ctypes.c_ulong
x.XDefaultRootWindow.argtypes = [ctypes.c_void_p]


class XButtonEvent(ctypes.Structure):
    _fields_ = [('type', ctypes.c_int), ('serial', ctypes.c_ulong), ('send_event', ctypes.c_int), ('display', ctypes.c_void_p),
                ('window', ctypes.c_ulong), ('root', ctypes.c_ulong), ('subwindow', ctypes.c_ulong), ('time', ctypes.c_ulong),
                ('x', ctypes.c_int), ('y', ctypes.c_int), ('x_root', ctypes.c_int), ('y_root', ctypes.c_int),
                ('state', ctypes.c_uint), ('button', ctypes.c_uint), ('same_screen', ctypes.c_int)]


class XCrossingEvent(ctypes.Structure):
    _fields_ = [('type', ctypes.c_int), ('serial', ctypes.c_ulong), ('send_event', ctypes.c_int), ('display', ctypes.c_void_p),
                ('window', ctypes.c_ulong), ('root', ctypes.c_ulong), ('subwindow', ctypes.c_ulong), ('time', ctypes.c_ulong),
                ('x', ctypes.c_int), ('y', ctypes.c_int), ('x_root', ctypes.c_int), ('y_root', ctypes.c_int),
                ('mode', ctypes.c_int), ('detail', ctypes.c_int), ('same_screen', ctypes.c_int), ('focus', ctypes.c_int),
                ('state', ctypes.c_uint)]


class XEvent(ctypes.Union):
    _fields_ = [('xbutton', XButtonEvent), ('xcrossing', XCrossingEvent), ('pad', ctypes.c_long * 24)]


x.XSendEvent.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_long, ctypes.POINTER(XEvent)]


def ignore(_display, _error):
    return 0


HANDLER = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)(ignore)
x.XSetErrorHandler(HANDLER)

d = x.XOpenDisplay(None)
if not d:
    sys.exit('no display')
w, pid, px, py = (int(value) for value in sys.argv[1:5])
kind, fmt, count, after, data = ctypes.c_ulong(), ctypes.c_int(), ctypes.c_ulong(), ctypes.c_ulong(), ctypes.c_void_p()
status = x.XGetWindowProperty(d, w, x.XInternAtom(d, b'_NET_WM_PID', 1), 0, 1, 0, 6, ctypes.byref(kind), ctypes.byref(fmt),
                              ctypes.byref(count), ctypes.byref(after), ctypes.byref(data))
owner = ctypes.cast(data, ctypes.POINTER(ctypes.c_ulong))[0] if status == 0 and data.value and count.value == 1 else None
if owner != pid:
    sys.exit('refused: window %d is not this process\'s (%r)' % (w, owner))
# The pointer enters the window first, as a person's does.
enter = XEvent()
enter.xcrossing.type = 7  # EnterNotify
enter.xcrossing.display = d
enter.xcrossing.window = w
enter.xcrossing.root = x.XDefaultRootWindow(d)
enter.xcrossing.x = px
enter.xcrossing.y = py
enter.xcrossing.same_screen = 1
x.XSendEvent(d, w, 1, 1 << 4, ctypes.byref(enter))
# A pointer moves before it presses: Chromium settles which view is under it from the motion.
for t, mask, state in ((6, 1 << 6, 0), (6, 1 << 6, 0), (4, 1 << 2, 0), (5, 1 << 3, 1 << 8)):  # MotionNotify x2, ButtonPress, ButtonRelease
    if t == 4:
        x.XFlush(d)
        time.sleep(0.15)
    e = XEvent()
    e.xbutton.type = t
    e.xbutton.display = d
    e.xbutton.window = w
    e.xbutton.root = x.XDefaultRootWindow(d)
    e.xbutton.x = px
    e.xbutton.y = py
    e.xbutton.button = 0 if t == 6 else 1
    e.xbutton.same_screen = 1
    e.xbutton.state = state
    x.XSendEvent(d, w, 1, mask, ctypes.byref(e))
x.XFlush(d)
print('sent')
