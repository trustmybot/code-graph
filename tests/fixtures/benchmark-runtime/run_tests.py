from shop.cart import Cart, checkout


def test_checkout():
    total, count, paid, both = checkout(Cart([1, 2]))
    assert (total, count, paid, len(both.items)) == (6, 2, 20, 4)


test_checkout()
