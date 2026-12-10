"""The ground truth for SQL's routines (trustmybot/tmb#141): sqlglot, an SQL parser written apart from the
code graph's SQL rules and sqlparser-rs. It only parses the files it is given; it never runs them.

    python3 -I sql_ground_truth.py <sqlglot folder> <dialect> <file>...

where the folder holds the pinned sqlglot the test setup unpacked (tests/lib/pinned-tools.ts). It goes
first on the import path, so no sqlglot installed for the interpreter is read; `-I` ignores PYTHONPATH,
so it is an argument.

prints, as JSON, sqlglot's version and for each file its routines, each `Create` expression whose kind is
FUNCTION or PROCEDURE, as `<kind> <name>@<start line>`: the name is the last part as written, the start
line that of the statement's first token. A file sqlglot raises on, or reads a statement of as a `Command`
(its fallback for syntax it does not support), is answered with the error instead.
"""

import json
import logging
import sys

sys.path.insert(0, sys.argv[1])

import sqlglot  # noqa: E402
from sqlglot import exp  # noqa: E402
from sqlglot.tokens import TokenType  # noqa: E402

ROUTINE_KINDS = ("FUNCTION", "PROCEDURE")

# sqlglot logs each Command fallback as a warning; the answer says it instead.
logging.getLogger("sqlglot").setLevel(logging.ERROR)


def statement_starts(tokens):
    """The first token of each statement, split at each `;` as sqlglot's parser splits a text."""
    starts = []
    current = None
    for token in tokens:
        if token.token_type == TokenType.SEMICOLON:
            current = None
        elif current is None:
            current = token
            starts.append(token)
    return starts


def name_identifier(create):
    """The identifier that is the last part of the routine's name."""
    node = create.this
    while node is not None and not isinstance(node, exp.Identifier):
        node = node.args.get("this")
    return node


def routines_of(path, dialect):
    with open(path, encoding="utf-8") as f:
        text = f.read()
    tokens = dialect.tokenize(text)
    expressions = dialect.parser().parse(tokens, text)
    commands = [e for e in expressions if isinstance(e, exp.Command)]
    if commands:
        return {"error": f"sqlglot read a statement as a Command: {commands[0].sql()[:80]}"}
    starts = statement_starts(tokens)
    found = []
    for expression in expressions:
        if expression is None:
            continue
        for create in expression.find_all(exp.Create):
            kind = create.args.get("kind")
            identifier = name_identifier(create)
            if kind not in ROUTINE_KINDS or identifier is None:
                continue
            at = identifier.meta.get("start", 0)
            line = max((s.line for s in starts if s.start <= at), default=identifier.meta.get("line", 1))
            found.append(f"{kind.lower()} {identifier.this}@{line}")
    return {"routines": sorted(found)}


def main():
    dialect = sqlglot.Dialect.get_or_raise(sys.argv[2])
    files = {}
    for path in sys.argv[3:]:
        try:
            files[path] = routines_of(path, dialect)
        except sqlglot.errors.SqlglotError as error:
            files[path] = {"error": str(error).splitlines()[0]}
    print(json.dumps({"version": sqlglot.__version__, "files": files}))


main()
