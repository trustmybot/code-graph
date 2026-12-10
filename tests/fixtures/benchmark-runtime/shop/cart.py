def logged(f):
    return f


def price(item):
    return item * 2


class Cart:
    def __init__(self, items):
        self.items = list(items)

    @property
    def total(self):
        return sum(map(price, self.items))

    @logged
    def count(self):
        return len(self.items)

    def __add__(self, other):
        return Cart(self.items + other.items)


def numbers(n):
    for i in range(n):
        yield i


def checkout(cart):
    total = cart.total
    count = cart.count()
    paid = 0
    for n in numbers(5):
        paid += price(n)
    both = cart + cart
    return total, count, paid, both
