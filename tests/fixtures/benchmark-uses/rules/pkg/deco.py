def logged(f):
    def wrapper(*args):
        return f(*args)

    return wrapper


def tagged(label):
    def apply(f):
        def inner(*args):
            return f(*args)

        return inner

    return apply
