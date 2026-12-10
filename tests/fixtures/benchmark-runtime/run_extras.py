from extras import Money
from extras.money import BIG, Shelf, guarded, lookup


def test_extras():
    assert (lookup(), guarded().cents, BIG.size, Shelf.SMALL.size) == (2, 5, 3, 1)
    assert Money.__module__ == "extras"


test_extras()
