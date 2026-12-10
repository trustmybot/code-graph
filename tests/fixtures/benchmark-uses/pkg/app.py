from pkg.a import relay
from pkg import b


def deco(f):
    return f


@deco
def greet():
    return relay("/") + b.relay("/")


def untested():
    return relay("never")


def caller_b():
    return b.relay("y")


def rewrap():
    return deco(greet)


def dyn(obj, name):
    return getattr(obj, name)()


def indirect(fn):
    return fn()


def shadow():
    relay = b.relay
    return relay("z")


def patched():
    return relay("p")
