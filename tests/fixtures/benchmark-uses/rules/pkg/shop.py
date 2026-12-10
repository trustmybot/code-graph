from pkg.deco import logged, tagged


@logged
def pay(amount):
    return amount


@tagged("slow")
def ship(parcel):
    return parcel


def refund(amount):
    return amount


class Account:
    def __init__(self, owner):
        self.owner = owner


class Savings(Account):
    pass
