"""Validated, platform-independent input protocol (physical keyboard codes)."""
import math

# DOM KeyboardEvent.code -> (PyAutoGUI key, Linux evdev code).
KEYS = {
    'Escape': ('esc', 1), 'Backspace': ('backspace', 14), 'Tab': ('tab', 15),
    'Enter': ('enter', 28), 'Space': ('space', 57), 'CapsLock': ('capslock', 58),
    'ShiftLeft': ('shiftleft', 42), 'ShiftRight': ('shiftright', 54),
    'ControlLeft': ('ctrlleft', 29), 'ControlRight': ('ctrlright', 97),
    'AltLeft': ('altleft', 56), 'AltRight': ('altright', 100),
    'MetaLeft': ('winleft', 125), 'MetaRight': ('winright', 126),
    'ArrowUp': ('up', 103), 'ArrowLeft': ('left', 105),
    'ArrowRight': ('right', 106), 'ArrowDown': ('down', 108),
    'Home': ('home', 102), 'End': ('end', 107), 'PageUp': ('pageup', 104),
    'PageDown': ('pagedown', 109), 'Insert': ('insert', 110), 'Delete': ('delete', 111),
    'Minus': ('-', 12), 'Equal': ('=', 13), 'BracketLeft': ('[', 26),
    'BracketRight': (']', 27), 'Semicolon': (';', 39), 'Quote': ("'", 40),
    'Backquote': ('`', 41), 'Backslash': ('\\', 43), 'Comma': (',', 51),
    'Period': ('.', 52), 'Slash': ('/', 53), 'IntlBackslash': ('\\', 86),
}
for row, start in [('QWERTYUIOP', 16), ('ASDFGHJKL', 30), ('ZXCVBNM', 44)]:
    KEYS.update({f'Key{letter}': (letter.lower(), start + i) for i, letter in enumerate(row)})
KEYS.update({f'Digit{digit}': (digit, i + 2) for i, digit in enumerate('1234567890')})
KEYS.update({f'F{i}': (f'f{i}', 58 + i if i <= 10 else 76 + i) for i in range(1, 13)})


def validate_input(value):
    """Return a minimal event, or None. Never accept command strings or paths."""
    if not isinstance(value, dict):
        return None
    kind = value.get('kind')
    if kind in ('release', 'heartbeat'):
        return {'kind': kind}
    if kind == 'move':
        x, y = value.get('x'), value.get('y')
        if all(type(n) in (int, float) and math.isfinite(n) and 0 <= n <= 1 for n in (x, y)):
            return {'kind': kind, 'x': float(x), 'y': float(y)}
    if kind == 'button' and type(value.get('button')) is int and value['button'] in (0, 1, 2) and type(value.get('down')) is bool:
        return {'kind': kind, 'button': value['button'], 'down': value['down']}
    if kind == 'key' and isinstance(value.get('code'), str) and value['code'] in KEYS and type(value.get('down')) is bool:
        return {'kind': kind, 'code': value['code'], 'down': value['down']}
    if kind == 'scroll' and all(type(value.get(n)) is int and -10 <= value[n] <= 10 for n in ('x', 'y')):
        return {'kind': kind, 'x': value['x'], 'y': value['y']}
    return None
