from pkg.deco import logged
from pkg.shop import Account, Savings, pay, refund, ship


def checkout():
    return pay(1)


def send():
    return ship("box")


def wrapped_refund():
    return logged(refund)(2)


def open_savings():
    return Savings("ana")


def open_account():
    return Account("bo")


def refund_both():
    pick = (lambda: refund(1), lambda: refund(2))
    return pick[0]() + pick[1]()
