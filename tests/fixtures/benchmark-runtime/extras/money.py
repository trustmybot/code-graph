class Money:
    def __init__(self, cents):
        self.cents = cents


class Box:
    def __init__(self, size):
        self.size = size


BIG: Box = Box(3)


class Shelf:
    SMALL: Box = Box(1)


class Guard:
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class Rows:
    def __init__(self, rows):
        self.rows = rows

    def first(self):
        return self.rows[0]

    def top(self):
        return (
            self
            .first()
        )


def query(rows) -> Rows:
    return Rows(rows)


def lookup():
    top = (
        query(
            [1, 2],
        )
    ).first()
    return top + Rows([top]).top()


def guarded():
    with Guard() as guard:
        pass
    guard.__exit__(None, None, None)
    return Money(5)
