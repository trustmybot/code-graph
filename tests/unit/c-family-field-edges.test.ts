// Field edges for C and C++ (CODE_GRAPH.md, "Edges on proof"): a read or a write of a field links the
// symbol that owns the access, as it owns a call, to the field node, only when the type of the object
// is proven. What an assignment, an increment or an initializer that names the field changes is
// written; any other access is a read, `p->items[0] = v` and `&p->x` among them. The fixtures are small
// programs of their own, and each expectation is read off the C and C++ standards (C11 6.2.1, 6.5.2.3,
// 6.7.9; [class.member.lookup], [basic.lookup.unqual], [class.base.init]), not off the graph's output.
// Each access is found by the comment on its line. Every case runs by name, and with the real clangd:
// with none on PATH those skip, unless CODE_GRAPH_REQUIRE_CLANGD is set, when they fail.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLayer, lookupSymbol, openGraphDb } from "../../src/index.ts";
import { git } from "../lib/git.ts";

setDefaultTimeout(60_000);

const HAS_CLANGD = spawnSync("clangd", ["--version"]).status === 0;
const CLANGD_REQUIRED = (process.env.CODE_GRAPH_REQUIRE_CLANGD ?? "") !== "";
if (!HAS_CLANGD && !CLANGD_REQUIRED) console.warn("skipped: the tests of c-family-field-edges.test.ts that need clangd: none on PATH");

const C_HEADER = `#ifndef JAR_H
#define JAR_H
struct at { int x, y; };
typedef struct jar {
  int count;
  int items[4];
  struct at at;
  struct jar *next;
  int (*open)(int);
  union { int id; float key; };
  struct { int z; } pos;
} jar_t;
typedef struct { int width; } lid;
struct other { int count; };
typedef struct jar *jar_p;
#endif
`;

const C_SOURCE = `#include <stddef.h>
#include "jar.h"
#define COUNT(p) ((p)->count)
#define DROP(x)
static struct jar shelf;
int forms(struct jar *p, jar_t v, lid *l, void *raw, struct jar **pp) {
  p->count = 1; /* site:assign */
  v.count += 2; /* site:augmented */
  p->count++; /* site:increment */
  --(p->count); /* site:parenthesized */
  p->items[0] = 3; /* site:element */
  p->at.x = 4; /* site:member */
  int *q = &p->count; /* site:address */
  p->open(5); /* site:callee */
  l->width = 6; /* site:unnamed-struct */
  v.id = 7; /* site:anonymous-union */
  ((struct jar *)raw)->count = 8; /* site:cast */
  (*pp)->count = 9; /* site:dereferenced */
  p->next->next->count = 10; /* site:chain */
  shelf.count = 11; /* site:variable */
  *q = p->count + p->count; /* site:twice */
  return p->count == 1; /* site:compared */
}
void made(void) {
  struct jar a = {.count = 1, .at = {.x = 2}}; /* site:designated */
  struct jar b = {.items[1] = 3}; /* site:designated-element */
  a = (struct jar){.id = 4}; /* site:compound */
  struct at many[] = {{.y = 5}}; /* site:designated-in-array */
  struct jar c = {1, {2}}; /* site:positional */
}
int silent(struct jar *p, jar_p alias, struct jar **pp) {
  int count = 1; /* site:local */
  count++; /* site:local-used */
  COUNT(p); /* site:macro-made */
  DROP(p->count); /* site:macro-dropped */
  p->pos.z = 1; /* site:unnamed-inner */
  return offsetof(struct jar, count); /* site:offsetof */
}
int hidden(struct jar *p) {
  struct other { int count; } o = {0};
  { struct other *p = &o; p->count = 1; } /* site:local-type */
  p->count = 2; /* site:after-block */
  return 0;
}
int typed(jar_p alias) {
  return alias->count; /* site:pointer-typedef */
}
`;

const CPP_HEADER = `#pragma once
namespace shop {
struct Mark { int line; int column; int* owner; };
class Base {
 public:
  int inherited = 0;
  int covered = 0;
};
class Cart : public Base {
 public:
  Cart(int count, int other);
  void add(int v);
  void run();
  static int total;
  static const int kMax = 3;
  int count_ = 0;
  Mark mark;
  int (*hook)(int);
  int twice_ = count_; // site:initial-value
  int slots[kMax]; // site:in-declaration
  int covered() const;
 private:
  int (*hook_)(int);
  int sum_;
};
template <typename T>
struct Keg : T {
  T value;
  int level;
  void fill() {
    level = 1; // site:template-bare
    this->level = 2; // site:template-this
    this->unknown = 3; // site:template-dependent
  }
};
}  // namespace shop
`;

const CPP_SOURCE = `#include "cart.hpp"
namespace shop {
int Cart::total = 0;
int level = 0;
Cart::Cart(int count, int other) : count_(count), mark{.line = 1}, sum_{other} {} // site:initializer
void Cart::add(int v) {
  this->count_ = v; // site:this
  count_ += v; // site:bare
  (*this).count_--; // site:star-this
  Cart::total = v; // site:class-name
  total++; // site:bare-static
  inherited = v; // site:inherited
  Base::inherited = v; // site:qualified-base
  mark.line = v; // site:bare-member
  auto later = [this] { return sum_; }; // site:lambda
  hook_(v); // site:cpp-callee
}
void Cart::run() {
  int count_ = 1; // site:shadow
  count_ = 2; // site:shadowed
  this->count_ = 3; // site:past-shadow
  for (int sum_ : slots) { sum_ = 4; } // site:loop-variable
  sum_ = 5; // site:after-loop
  level = 6; // site:namespace-variable
  auto by = [](int sum_) { return sum_; }; // site:lambda-parameter
  struct Inner { int count_; void go() { count_ = 7; } }; // site:local-class
  delete this; // site:delete
}
void outside(Cart& r, Cart* p, const Mark m, int count_) {
  r.count_ = 1; // site:reference
  p->mark.column = m.line; // site:both
  count_ = 2; // site:parameter
  Mark n{.line = 3}; // site:designated
  p->Base::inherited = 4; // site:qualified-member
  delete p->mark.owner; // site:delete-member
  (p->hook)(5); // site:callee-in-parentheses
  auto [line, column] = m; line = 6; // site:structured-binding
}
int kegs(Keg<Base>* k) {
  return k->level; // site:template-object
}
}  // namespace shop
`;

// What hides a member, each form beside an access of the same member that nothing hides.
const HIDING_SOURCE = `#include <cstddef>
#include <functional>
#include <utility>
void take(...);
struct Pair { int first, second; };
enum class Hue { args, other };
class Log {
  int args;
  std::size_t size;
  Pair pairs[2];
  template <typename... Args> void pack(const char* fmt, Args&&... args) { take(fmt, std::forward<Args>(args)...); } // site:pack
  template <std::size_t size> void value(const char (&text)[size]) { take(text, size); } // site:value-parameter
  template <std::size_t... size> void values() { take(size...); } // site:value-pack
  template <auto size> void any() { take(size); } // site:auto-parameter
  template <int n> void beside() { take(size, n); } // site:beside-parameter
  template <template <int size> class T> void inner() { take(size); } // site:inner-template
  template <int size> int declared(int a = size); // site:declared-template
  int prototype(int size, int a = sizeof(size)); // site:prototype
  int after_prototype(int a = sizeof(size)); // site:after-prototype
  void forms(Pair pair, std::function<void(int size)> call, void (*back)(int size));
};
void Log::forms(Pair pair, std::function<void(int size)> call, void (*back)(int size)) {
  take(size); // site:type-parameters
  { auto [args, b] = pair; take(args); } // site:binding
  for (auto& [args, b] : pairs) take(args); // site:loop-binding
  for (auto& pairs : pairs) take(pairs.first); // site:loop-over-member
  if (int args = 1; args) take(args); // site:if-initializer
  if (int args = 1) take(args); else take(args); // site:condition
  while (int args = 0) take(args); // site:while-condition
  switch (int args = 1) { default: take(args); } // site:switch-condition
  for (int args = 0; args < 2; args++) take(args); // site:for-initializer
  try { take(args); } catch (int args) { take(args); } // site:catch
  auto a = [args = 1] { take(args); }; // site:init-capture
  auto b = [n = args] { take(n); }; // site:captured-member
  auto c = []<int args>() { take(args); }; // site:lambda-template
  { enum { args }; take(args); } // site:local-enumerator
  { enum class In { args }; take(this->args, args); } // site:scoped-enumerator
  { using enum Hue; take(args); } // site:using-enum
  { extern int args(); take(args); } // site:local-function
  { struct args {}; take(sizeof(args)); } // site:local-tag
  args = 1; // site:after-blocks
}
struct Call {
  int args;
  template <typename... A> Call(A&&... args) : args{take2(std::forward<A>(args)...)} {} // site:constructor-pack
  template <typename... A> static int take2(A&&...);
};
`;

const NESTING_SOURCE = `template <typename T> void take(T);
struct Far { static int n(); enum { kind = 1 }; };
struct Out {
  static int cap, n, kind, size, plain, later;
  struct Enumerator { enum { cap = 3 }; int f() { return cap; } }; // site:enumerator
  struct Named { enum E { cap }; int f() { return cap; } }; // site:named-enumerator
  struct Scoped { enum class E { cap }; int f() { return cap; } }; // site:scoped-member-enumerator
  struct Method { static int n(); auto f() { return &n; } }; // site:method
  struct Template { template <typename T> static int n(); auto f() { return &n<int>; } }; // site:method-template
  struct Type { struct n; int f() { return sizeof(n*); } }; // site:nested-type
  struct Alias { using n = int; int f() { return sizeof(n); } }; // site:alias
  struct Pointer { typedef int (*n)(int); int f() { return sizeof(n); } }; // site:typedef
  struct FromBase : Far { int f() { take(&n); return kind; } }; // site:base-member
  struct Using : Far { using Far::kind; int f() { return kind; } }; // site:using
  struct Friend { friend int plain(Friend); int f() { return plain; } }; // site:friend
  struct Free { int f() { return plain; } }; // site:outward
  template <int size> struct Keg { int f() { return size; } int g() { return plain; } }; // site:class-parameter
  template <int size> struct Barrel { int f(); };
  template <typename T> struct Dependent : T { int f() { return plain; } }; // site:dependent-base
  struct { int cap; int f() { return cap; } } unnamed; // site:unnamed
  typedef struct { int cap; int f() { return cap; } } Given; // site:typedef-name
  struct Own { int f() { return later; } int later; }; // site:own-field
  struct Apart;
  operator bool();
};
Out::operator bool() { return cap; } // site:conversion
template <int kind> int Out::Barrel<kind>::f() { take(plain); return kind; } // site:out-of-line-parameter
struct Out::Apart { enum { cap }; int f() { take(plain); return cap; } }; // site:apart
struct Base { int size; static int open; };
struct Derived : Base {
  int size();
  enum { open };
  auto f() { return &Derived::size; } // site:qualified-method
  int g() { return this->open; } // site:this-enumerator
  int h() { return Base::open; } // site:past-enumerator
};
Base apart;
int* at_file_level = &apart.size; // site:file-level
int through(Derived* p, Base* b) {
  take(p->open); // site:arrow-enumerator
  return b->size; // site:arrow-base
}
`;

/** Classes that do not compile as they stand: a base nothing declares, and macros nothing defines. */
const UNKNOWN_SOURCE = `struct Deep { static int cap; int held;
  struct Lost : Missing { int f() { return cap; } }; // site:unknown-base
  struct Made { DECLARE(cap); int f() { return cap; } }; // site:macro-member
  struct Filled { MEMBERS(int); int f() { return cap; } }; // site:macro-of-members
  struct Guarded { int cap GUARDED_BY(mu); int f() { return cap; } }; // site:macro-after
  class EXPORT Marked { int f() { return cap; } int cap; }; // site:macro-in-head
  class EXPORT Based : public Deep { int f() { return cap; } int cap; }; // site:macro-before-base
  struct Known { int f() { return cap; } }; // site:known
};
struct Under : Deep { DECLARE(held); int f() { return held; } }; // site:macro-over-base
struct Copied : Deep { NO_COPY(Copied); int f() { return held; } }; // site:macro-beside-base
struct Plain : Deep { int f() { return held; } }; // site:plain-over-base
`;

// Each declarator the C++ grammar has, as the parameter or the local `m` of a member function whose class
// has a field `m`. The name of each hides the field, and `kept`, read beside it, stays the class's.
const PARAMETER_FORMS: Record<string, string> = {
  "a name": "int m",
  "a pointer": "int *m",
  "a pointer to a pointer": "int *const *m",
  "a qualified pointer": "int *const m",
  "a reference": "int &m",
  "an rvalue reference": "int &&m",
  "an array": "int m[3]",
  "an array of arrays": "int m[2][3]",
  "an array of pointers": "int *m[2]",
  "a function": "int m(int)",
  "a function returning a pointer": "int *m(int)",
  "a function returning a function pointer": "int (*m(int))(int)",
  "a function pointer": "int (*m)(int)",
  "a function pointer with no parameter": "void (*m)()",
  "a function pointer returning one": "int (*(*m)(int))(int)",
  "a pointer to a function pointer": "int (**m)(int)",
  "a reference to a function pointer": "int (*&m)(int)",
  "an array of function pointers": "int (*m[3])(int)",
  "a pointer to an array": "int (*m)[3]",
  "a reference to an array": "int (&m)[3]",
  "parentheses": "int (m)",
  "two parentheses": "int ((m))",
  "parentheses after a class": "Key (m)",
  "a pointer before parentheses": "int *(m)",
  "a pointer in parentheses": "int (*m)",
  "an array of what is in parentheses": "int (m)[3]",
  "parentheses and a default": "int (m) = 1",
  "an attribute": "int m [[maybe_unused]]",
  "an attribute in a function pointer": "int (*m [[maybe_unused]])(int)",
  "a default": "int m = 1",
  "a placeholder": "auto m",
  "a placeholder's reference": "auto&& m",
  "a pack of placeholders": "auto&&... m",
  "a pointer to a data member": "int Num::*m",
  "a qualified pointer to a data member": "int Num::*const m",
  "a pointer to a data member of a nested class": "int ns::In::*m",
  "a pointer to a data member of a template's class": "int Box<int>::*m",
  "a pointer to a data member of a global class": "int ::Num::*m",
  "a pointer to a data member that is a pointer": "int *Num::*m",
  "a pointer to a data member of a class type": "Key Num::*m",
  "a pointer to a data member in parentheses": "int (Num::*m)",
  "a pointer to an array member": "int (Num::*m)[3]",
  "an array of pointers to data members": "int Num::*m[3]",
  "a reference to a pointer to a data member": "int Num::*&m",
  "a pointer to a pointer to a data member": "int Num::**m",
  "a pointer to a data member with an attribute": "int Num::*m [[maybe_unused]]",
  "a pointer to a data member with a default": "int Num::*m = nullptr",
  "a pointer to a member function": "void (Num::*m)()",
  "a pointer to a const member function": "int (Num::*m)(int) const noexcept",
  "a qualified pointer to a member function": "void (Num::*const m)()",
  "a pointer to a member function of a nested class": "void (ns::In::*m)()",
  "a pointer to a member function of a template's class": "void (Box<int>::*m)()",
  "a pointer to a member function that returns a class": "Key (Num::*m)(Key)",
  "a pointer to a member function that returns a pointer": "Key *(Num::*m)(Key)",
  "a pointer to a member function with a default": "void (Num::*m)() = nullptr",
  "an array of pointers to member functions": "void (Num::*m[3])()",
  "a reference to a pointer to a member function": "void (Num::*&m)()",
  "a pointer to a pointer to a member function": "void (Num::**m)()",
  "a function returning a pointer to a member function": "void (Num::*m(int))()",
  "a function pointer returning a pointer to a member function": "void (Num::*(*m)(int))()",
  "a pointer to a member that is a function pointer": "void (*Num::*m)()",
};

const LOCAL_FORMS: Record<string, string> = {
  "a name": "int m = 1",
  "a name after others": "int *a = nullptr, b[2] = {}, m = 1",
  "a pointer": "Key *m = nullptr",
  "a reference": "Key &m = made<Key&>()",
  "an array": "int m[] = {1}",
  "an argument list": "int m(3)",
  "braces": "int m{3}",
  "a static": "static int m = 1",
  "a declared function": "int m(int)",
  "parentheses": "int (m)",
  "parentheses and a value": "int (m) = 1",
  "parentheses and an argument list": "int (m)(3)",
  "parentheses before another name": "int (m), b",
  "another name after parentheses": "int (b), *c, m",
  "two parentheses": "int ((m))",
  "a placeholder in parentheses": "auto (m) = 1",
  "parentheses after a class of the file": "Key (m)",
  "parentheses and a value after a class of the file": "Key (m) = Key()",
  "parentheses after a qualified class": "ns::In (m)",
  "parentheses after a template's class": "Box<int> (m)",
  "a pointer before parentheses": "int *(m) = nullptr",
  "a class's pointer before parentheses": "Key *(m) = nullptr",
  "a pointer in parentheses": "int (*m)",
  "a reference in parentheses": "Key (&m) = made<Key&>()",
  "a function pointer with no parameter": "void (*m)()",
  "a function pointer with no parameter and a value": "void (*m)() = nullptr",
  "a function pointer with a class's parameter": "void (*m)(Key) = nullptr",
  "a function pointer with a parameter": "void (*m)(int) = nullptr",
  "a function pointer after another": "void (*b)() = nullptr, (*m)() = nullptr",
  "a function pointer that returns a class": "Key (*m)() = nullptr",
  "a function pointer that returns a pointer": "Key *(*m)() = nullptr",
  "a function pointer that returns a class of a namespace": "ns::In (*m)() = nullptr",
  "a function pointer returning one": "void (*(*m)())() = nullptr",
  "a qualified function pointer": "void (*const m)() = nullptr",
  "a reference to a function": "void (&m)() = made<void (&)()>()",
  "an array of function pointers": "void (*m[2])() = {}",
  "a pointer to an array": "int (*m)[3] = nullptr",
  "a reference to an array": "int (&m)[3] = made<int (&)[3]>()",
  "a class's reference to an array": "Key (&m)[3] = made<Key (&)[3]>()",
  "a structured binding": "auto [m, b] = Two{}",
  "a structured binding by reference": "const auto& [b, m] = Two{}",
  "a pointer to a data member": "int Num::*m = nullptr",
  "a pointer to a data member with no value": "int Num::*m",
  "a pointer to a data member in braces": "int Num::*m{nullptr}",
  "a pointer to a data member after another": "int Num::*b = nullptr, Num::*m = nullptr",
  "a pointer to a data member in parentheses": "int (Num::*m) = nullptr",
  "a pointer to an array member": "int (Num::*m)[3] = nullptr",
  "a pointer to a data member of a class type": "Key Num::*m = nullptr",
  "an array of pointers to data members": "int Num::*m[2] = {}",
  "a pointer to a member function": "void (Num::*m)() = nullptr",
  "a pointer to a member function with no value": "void (Num::*m)()",
  "a pointer to a member function in braces": "void (Num::*m)(){nullptr}",
  "a pointer to a member function with an argument list": "void (Num::*m)()(nullptr)",
  "a pointer to a member function with a parameter": "void (Num::*m)(int) = nullptr",
  "a pointer to a member function with a class's parameter": "void (Num::*m)(Key) = nullptr",
  "a pointer to a const member function": "int (Num::*m)(int) const = nullptr",
  "a pointer to a member function of a template's class": "void (Box<int>::*m)() = nullptr",
  "a pointer to a member function that returns a class": "Key (Num::*m)() = nullptr",
  "a pointer to a member function that returns a pointer": "Key *(Num::*m)() = nullptr",
  "a pointer to a member function after another": "void (Num::*b)() = nullptr, (Num::*m)() = nullptr",
  "a static pointer to a member function": "static void (Num::*m)() = nullptr",
  "an array of pointers to member functions": "void (Num::*m[2])() = {}",
  "a pointer to a pointer to a member function": "void (Num::**m)() = nullptr",
  "a reference to a pointer to a member function": "void (Num::*&m)() = made<void (Num::*&)()>()",
  "a function pointer returning a pointer to a member function": "void (Num::*(*m)())() = nullptr",
  "a typedef": "typedef int m",
  "a typedef of a function pointer": "typedef int (*m)(Key)",
  "a typedef of a pointer to a data member": "typedef int Num::*m",
  "a typedef of a pointer to a member function": "typedef void (Num::*m)()",
  "an alias": "using m = int",
  "a using-declaration": "using ns::m",
  "the first name of a using-declaration": "using ns::m, ns::b",
  "the last name of a using-declaration": "using ns::b, ns::m",
  "a name between others of a using-declaration": "using ns::b, ::ns::m, ns::In",
  "a using-declaration of global names": "using ::global, ns::m",
  "an anonymous union": "union { int m; char c; }",
  "a static anonymous union": "static union { int m; char c; }; c = 0",
  "a pointer in an anonymous union": "union { char c; int *b, *m; }",
  "a pointer to a data member in an anonymous union": "union { char c; int Num::*m; }",
  "a pointer to a member function in an anonymous union": "union { char c; void (Num::*m)(); }",
  "a struct in an anonymous union": "union { char c; struct { int b, m; }; }",
};

/** Heads of a statement that declare `m`, whose body reads it. */
const HEAD_FORMS: Record<string, string> = {
  "a condition": "if (int m = 1)",
  "a pointer to a data member in a condition": "if (int Num::*m = nullptr)",
  "a pointer to a member function in a condition": "if (void (Num::*m)() = nullptr)",
  "a function pointer in a condition": "while (void (*m)() = nullptr)",
  "a function pointer that returns a class in a condition": "if (Key *(*m)() = nullptr)",
  "a function pointer before a condition": "if (void (*m)() = nullptr; kept)",
  "a structured binding before a condition": "if (auto [m, b] = Two{}; b)",
  "a for statement": "for (int b = 0, m = 0; b < 1; b++)",
  "a function pointer in a for statement": "for (void (*m)() = nullptr; kept;)",
  "a pointer to a member function in a for statement": "for (void (Num::*m)() = nullptr; kept;)",
  "a range-based for": "for (int (&m)[3] : made<int (&)[2][3]>())",
  "a pointer to a data member in a range-based for": "for (int Num::*m : made<int Num::*(&)[2]>())",
  "a pointer to a member function in a range-based for": "for (void (Num::*m)() : made<void (Num::*(&)[2])()>())",
  "a catch clause": "try { take(0); } catch (const Key& m)",
  "a pointer to a data member in a catch clause": "try { take(0); } catch (int Num::*m)",
  "a pointer to a member function in a catch clause": "try { take(0); } catch (void (Num::*m)())",
};

const TEMPLATE_FORMS: Record<string, [head: string, parameters: string, read: string]> = {
  "a pack": ["typename... A", "A... m", "m..."],
  "a pack of references": ["typename... A", "A&... m", "m..."],
  "a pack of rvalue references": ["typename... A", "A&&... m", "m..."],
  "a pointer to a data member": ["typename T", "int T::*m", "m"],
  "a pointer to a data member of any type": ["typename R, typename T", "R T::*m", "m"],
  "a pointer to a member function": ["typename T", "void (T::*m)(int)", "m"],
  "a pointer to a member function of any type": ["typename R, typename T, typename... A", "R (T::*m)(A...)", "m"],
  "a pointer to a data member as a template's parameter": ["int Num::*m", "", "m"],
  "a pointer to a member function as a template's parameter": ["void (Num::*m)()", "", "m"],
  "a function pointer as a template's parameter": ["void (*m)()", "", "m"],
};

const DECLARATORS_HEADER = `#define TAKES take
template <typename... A> void take(A&&...);
template <typename T> T made();
struct Key { Key(); Key(int); };
struct Two { int first, second; };
struct Num { int len; void go(); };
template <typename T> struct Box { int held; void go(); };
int global;
namespace ns { struct In { int at; void go(); }; int m, b; }
`;

const number = (forms: Record<string, unknown>) => Object.keys(forms).map((form, i) => [form, i] as const);

const DECLARATORS_SOURCE = `${DECLARATORS_HEADER}class Forms {
  int m, kept;
${number(PARAMETER_FORMS).map(([form, i]) => `  void parameter${i}(${PARAMETER_FORMS[form]}) { take(${form.startsWith("a pack") ? "m..." : "m"}, kept); } // site:parameter-${i}`).join("\n")}
${number(LOCAL_FORMS).map(([form, i]) => `  void local${i}() { ${LOCAL_FORMS[form]}; take(${/typedef|alias/.test(form) ? "sizeof(m)" : "m"}, kept); } // site:local-${i}`).join("\n")}
${number(HEAD_FORMS).map(([form, i]) => `  void head${i}() { ${HEAD_FORMS[form]} { take(m, kept); } } // site:head-${i}`).join("\n")}
${number(TEMPLATE_FORMS).map(([form, i]) => `  template <${TEMPLATE_FORMS[form]![0]}> void template${i}(${TEMPLATE_FORMS[form]![1]}) { take(${TEMPLATE_FORMS[form]![2]}, kept); } // site:template-${i}`).join("\n")}
};
`;

// What is around those forms: where a name is bound, from where on, and what binds none.
const MEMBER_POINTERS_SOURCE = `${DECLARATORS_HEADER}struct Widget { int size; void run(); };
class Slot {
  Widget* object;
  void (Widget::*method)();
  int Widget::*part;
  int plain;
  Slot(Widget* object, void (Widget::*method)(), int Widget::*part) : object(object), method(method), part(part) {} // site:constructor
  void set(void (Widget::*method)()) { this->method = method; } // site:setter
  void call() { (object->*method)(); take(object->*part); } // site:through-members
  void put(int v) { object->*part = v; } // site:write-through
  void lambda() { take([](void (Widget::*method)(), int Widget::*part) { take(method, part); }); } // site:lambda-parameters
  void captured() { take([this](int Widget::*part) { take(part, plain); }); } // site:lambda-capture
  void prototype() { void (Widget::*other)(int plain); take(other, plain); } // site:prototype-parameter
  void before() { take(plain); void (*plain)() = nullptr; } // site:before-declared
  void after() { { void (*plain)() = nullptr; int Widget::*part = nullptr; } take(plain); } // site:after-block-of-pointers
  void after_union() { { union { int plain; }; plain = 1; } plain = 2; } // site:after-union
  void before_union() { plain = 2; union { int plain; }; } // site:before-union
  void named_union() { union { int plain; } u; u.plain = 1; plain = 2; } // site:named-union
  void union_type() { union U { int plain; }; plain = 2; } // site:union-type
  void calls() { take(plain); (take)(plain); TAKES(plain); int(plain) + 1; } // site:calls
  void product(int by) { by = by * (plain); by & (plain); } // site:product
  void (Widget::*give(int plain))() { take(plain, method); return nullptr; } // site:returns-method-pointer
  void (*hand(int plain))() { take(plain, method); return nullptr; } // site:returns-function-pointer
  int Widget::*part_of(int plain) { take(plain); return nullptr; } // site:returns-member-pointer
};
template <typename T> class Bound {
  T* object;
  void (T::*handler)(int);
  int T::*part;
  Bound(T* object, void (T::*handler)(int), int T::*part) : object(object), handler(handler), part(part) {} // site:template-constructor
  void set(void (T::*handler)(int)) { take(handler, object); } // site:template-setter
};
class Num2 { int len; int get(Num2* p, int Num2::*len) { return p->*len; } }; // site:data-member-pointer
int Num::*pick(int at) { take(at); return nullptr; }
struct A { static int m; }; struct B { static int b; };
struct Outside {
  static int m, kept;
  struct Data { int Num::*m; void f() { take(m, kept); } }; // site:data-member
  struct Method { void (Num::*m)(); void f() { take(m, kept); } }; // site:method-member
  struct Made { Key (Num::*m)(); void f() { take(m, kept); } }; // site:class-method-member
  struct Typed { typedef void (Num::*m)(); void f() { take(sizeof(m), kept); } }; // site:typedef-member
  template <int Num::*m> struct Given { void f() { take(m, kept); } }; // site:class-template
  struct Pair : A, B { using A::m, B::b; void f() { take(m, kept); } }; // site:using-pair
};
`;

// In C the locals hide the file's variables, whose type says which field is accessed.
const DECLARED_C = `struct tin { int count, id; };
typedef struct cup { int count; } cup_t;
#define CALLED
struct tin held, *kept;
void forms_of_c(void) {
  { struct cup (held); held.count = 1; } /* site:tag-in-parentheses */
  { cup_t (held); held.count = 1; } /* site:name-in-parentheses */
  { cup_t (*held) = 0; held->count = 1; } /* site:pointer-in-parentheses */
  { cup_t (*held)[2] = 0; held[0][0].count = 1; } /* site:pointer-to-array */
  { cup_t held[2], *kept; held[0].count = kept->count; } /* site:array-and-pointer */
  { int (*held)(void) = 0; kept->count = held(); } /* site:function-pointer */
  { typedef cup_t (CALLED *back)(cup_t); cup_t one; one.count = 1; } /* site:macro-in-typedef */
  held.count = kept->id; /* site:file-variables */
}
int old(held, kept) struct cup held, *kept; { return held.count + kept->count; } /* site:old-style */
`;

const UNPROVEN_C = `struct lone { int only; };
int guess(void *p) {
  return ((struct nowhere *)p)->only + make()->only; /* site:unproven */
}
int macros(struct MAKE(lone) *p) {
  return p->only; /* site:macro-type */
}
`;

// A statement that either calls or declares ([stmt.ambig]), by what the file alone does not say.
const UNSURE_SOURCE = `struct Scale { enum Level { kLow }; };
struct Dial {
  typedef void (*Done)();
  Done pick(int);
  void Level(int);
  int *key_, lv;
  void call_of_call() { pick(*key_)(); } // site:call-of-call
  void function_or_type() { Level(lv); } // site:function-or-type
};
`;

// Declarators an unknown macro breaks: their names are lost, and still hide the members they may name.
const BROKEN_SOURCE = `class Torn {
  int m, kept;
  void pointer(int *__ptr32 m) { take(m, kept); } // site:pointer
  void aligned() { int ALIGNED(4) m; take(m, kept); } // site:aligned
  void valued() { int ALIGNED(4) m = 2; take(m, kept); } // site:valued
  void placeholder() { auto ALIGNED(4) m = 2; take(m, kept); } // site:placeholder
  void array() { char ALIGNED(16) m[4]; take(m[0], kept); } // site:array
  void arrays() { char ALIGNED(16) b[4], m[4]; take(m[0], kept); } // site:arrays
  void pointer_to_array() { char ALIGNED(16) (*m)[4]; take(m, kept); } // site:pointer-to-array
  void condition() { if (int ALIGNED(4) m = 2) take(m, kept); } // site:condition
  void block() { { auto ALIGNED(4) m = 2; } take(m); } // site:after-block
  void sized() { char ALIGNED(16) b[sizeof(kept)]; take(m); } // site:size
  void statements() { int b(4); m = b; kept += m; } // site:statements
  void unended() { int b = 4 NOTHING(b) m = b; } // site:after-value
  void ended() { Torn MAKE(4) m += 2; take(m); } // site:after-ended-macro
};
`;

// A pointer to a member behind a typedef is a field with a node. What `->*` and `.*` give is the member
// it points to: their right operand is read, whatever is done to the whole ([expr.mptr.oper]).
const THROUGH_SOURCE = `struct Leaf { int tip; };
struct Twig { Leaf* leaf; };
struct Cell { int len; };
typedef int Cell::*Ref;
typedef Leaf* Twig::*Link;
struct Opt {
  Ref r_; Link l_; Twig* t_; Cell* p_; Cell n_; Opt* o_;
  void increment() { (p_->*r_)++; } // site:increment
  void decrement() { --(p_->*r_); } // site:decrement
  void decrement_bare() { --p_->*r_; } // site:decrement-bare
  void augment() { (p_->*r_) += 2; } // site:augment
  void nested() { ((p_->*r_)) = 2; } // site:parentheses
  void assign(int v) { p_->*r_ = v; } // site:assign
  void dot() { n_.*r_ = 1; } // site:dot
  void dot_increment() { (n_.*r_)++; } // site:dot-increment
  void own() { p_->*this->r_ = 1; } // site:own
  void dot_own() { n_.*this->r_ = 1; } // site:dot-own
  void object() { (o_->p_->*r_)++; } // site:object
  void repoint(Opt* o) { o->r_ = r_; r_ = o->r_; } // site:repoint
  void past() { (t_->*l_)->tip = 1; } // site:past
};
void chain(Cell* p, Opt* o) { p->*o->r_ = 1; } // site:chain
void chain_dot(Cell& n, Opt& o) { n.*o.r_ += 1; } // site:chain-dot
void chain_far(Cell* p, Opt* o) { p->*o->o_->r_ = 1; } // site:chain-far
void chain_group(Cell* p, Opt* o) { p->*(o->r_) = 1; } // site:chain-group
void chain_increment(Cell* p, Opt* o) { (p->*o->r_)++; } // site:chain-increment
void group_increment(Cell* p, Opt* o) { (p->*(o->r_))++; } // site:group-increment
void product(int by, Opt* o) { by * (o->n_.len = 2); } // site:product
void local(Cell* p, Ref r_) { p->*r_ = 1; (p->*r_)++; } // site:local
`;

// From fmt's gtest-extra-test.cc: an error in what is read as a list of parameters holds the code after it.
const TORN_CALLS = `FMT_NORETURN void throw_system_error() {
      EXPECT_THROW_MSG(throw runtime_error("a"), runtime_error, "b"), "");
  int n = 0;
  (void)n;
  EXPECT_SYSTEM_ERROR(throw_system_error(), EDOM, "test");
  EXPECT_NONFATAL_FAILURE(
      "Expected: throw_exception() throws an exception of "
      "type std::system_error.\\n  Actual: it throws a different type.");
      "expected failure");
}
      << "unexpected failure";
      EXPECT_SYSTEM_ERROR(throw_system_error(), EDOM, "other")
}
`;

const FILES: Record<string, string> = {
  ".gitignore": ".code-graph/\nbuild/\n",
  "jar.h": C_HEADER,
  "jar.c": C_SOURCE,
  "cart.hpp": CPP_HEADER,
  "cart.cc": CPP_SOURCE,
  "unproven.c": UNPROVEN_C,
  "declared.c": DECLARED_C,
  "hiding.cc": HIDING_SOURCE,
  "nesting.cc": NESTING_SOURCE,
  "unknown.cc": UNKNOWN_SOURCE,
  "declarators.cc": DECLARATORS_SOURCE,
  "pointers.cc": MEMBER_POINTERS_SOURCE,
  "unsure.cc": UNSURE_SOURCE,
  "through.cc": THROUGH_SOURCE,
  "broken.cc": BROKEN_SOURCE,
  "torn.cc": TORN_CALLS,
};

let project: string;

beforeAll(() => {
  project = realpathSync(mkdtempSync(path.join(tmpdir(), "code-graph-c-field-edges-")));
  git(project, "init", "-q", "-b", "main");
  for (const [file, text] of Object.entries(FILES)) writeFileSync(path.join(project, file), text);
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "first");
  // The unproven files are left out of the database: they do not compile.
  mkdirSync(path.join(project, "build"));
  const entry = (file: string, command: string) => ({ directory: project, file, command: `${command} -c ${file}` });
  writeFileSync(path.join(project, "build/compile_commands.json"), JSON.stringify([...["jar.c", "declared.c"].map((file) => entry(file, "cc -std=c11")), ...["cart.cc", "hiding.cc", "nesting.cc", "declarators.cc", "pointers.cc", "through.cc", "unsure.cc"].map((file) => entry(file, "c++ -std=c++20"))]));
});

afterAll(() => {
  if (project) rmSync(project, { recursive: true, force: true });
});

/** The line of a file that ends with the comment `site:<marker>`. */
function lineOf(file: string, marker: string): number {
  const line = FILES[file]!.split("\n").findIndex((l) => new RegExp(`site:${marker}( \\*/)?$`).test(l)) + 1;
  if (line === 0) throw new Error(`no line marked site:${marker} in ${file}`);
  return line;
}

/** The field edges of each marked line, by its file and marker: in C, in C++, and those no rule proves. */
const C_EDGES: Record<string, string[]> = {
  assign: ["forms writes jar.count"],
  augmented: ["forms writes jar.count"],
  increment: ["forms writes jar.count"],
  parenthesized: ["forms writes jar.count"],
  element: ["forms reads jar.items"],
  member: ["forms reads jar.at", "forms writes at.x"],
  address: ["forms reads jar.count"],
  callee: ["forms reads jar.open"],
  "unnamed-struct": ["forms writes lid.width"],
  "anonymous-union": ["forms writes jar.id"],
  cast: ["forms writes jar.count"],
  dereferenced: ["forms writes jar.count"],
  chain: ["forms reads jar.next", "forms writes jar.count"],
  variable: ["forms writes jar.count"],
  twice: ["forms reads jar.count"],
  compared: ["forms reads jar.count"],
  designated: ["made writes at.x", "made writes jar.at", "made writes jar.count"],
  "designated-element": ["made reads jar.items"],
  compound: ["made writes jar.id"],
  "designated-in-array": ["made writes at.y"],
  positional: [],
  local: [],
  "local-used": [],
  "macro-made": [],
  "macro-dropped": [],
  "unnamed-inner": ["silent reads jar.pos"],
  offsetof: [],
  "local-type": [],
  "after-block": ["hidden writes jar.count"],
};

const CPP_EDGES: Record<string, string[]> = {
  initializer: ["shop.Cart.Cart writes shop.Cart.count_", "shop.Cart.Cart writes shop.Cart.mark", "shop.Cart.Cart writes shop.Cart.sum_", "shop.Cart.Cart writes shop.Mark.line"],
  this: ["shop.Cart.add writes shop.Cart.count_"],
  bare: ["shop.Cart.add writes shop.Cart.count_"],
  "star-this": ["shop.Cart.add writes shop.Cart.count_"],
  "class-name": ["shop.Cart.add writes shop.Cart.total"],
  "bare-static": ["shop.Cart.add writes shop.Cart.total"],
  inherited: ["shop.Cart.add writes shop.Base.inherited"],
  "qualified-base": ["shop.Cart.add writes shop.Base.inherited"],
  "bare-member": ["shop.Cart.add reads shop.Cart.mark", "shop.Cart.add writes shop.Mark.line"],
  "cpp-callee": [],
  shadow: [],
  shadowed: [],
  "past-shadow": ["shop.Cart.run writes shop.Cart.count_"],
  "loop-variable": ["shop.Cart.run reads shop.Cart.slots"],
  "after-loop": ["shop.Cart.run writes shop.Cart.sum_"],
  "namespace-variable": [],
  "lambda-parameter": [],
  "local-class": [],
  delete: [],
  reference: ["shop.outside writes shop.Cart.count_"],
  both: ["shop.outside reads shop.Cart.mark", "shop.outside reads shop.Mark.line", "shop.outside writes shop.Mark.column"],
  parameter: [],
  designated: ["shop.outside writes shop.Mark.line"],
  "qualified-member": ["shop.outside writes shop.Base.inherited"],
  "delete-member": ["shop.outside reads shop.Cart.mark", "shop.outside reads shop.Mark.owner"],
  "callee-in-parentheses": ["shop.outside reads shop.Cart.hook"],
  "structured-binding": [],
};

const CPP_HEADER_EDGES: Record<string, string[]> = {
  "initial-value": ["shop.Cart reads shop.Cart.count_"],
  "in-declaration": ["shop.Cart reads shop.Cart.kMax"],
  "template-bare": ["shop.Keg.fill writes shop.Keg.level"],
  "template-this": ["shop.Keg.fill writes shop.Keg.level"],
  "template-dependent": [],
};

const HIDING_EDGES: Record<string, string[]> = {
  pack: [],
  "value-parameter": [],
  "value-pack": [],
  "auto-parameter": [],
  "beside-parameter": ["Log.beside reads Log.size"],
  "inner-template": ["Log.inner reads Log.size"],
  "declared-template": [],
  prototype: [],
  "after-prototype": ["Log reads Log.size"],
  "type-parameters": ["Log.forms reads Log.size"],
  binding: [],
  "loop-binding": ["Log.forms reads Log.pairs"],
  "if-initializer": [],
  condition: [],
  "while-condition": [],
  "switch-condition": [],
  "for-initializer": [],
  catch: ["Log.forms reads Log.args"],
  "init-capture": [],
  "lambda-template": [],
  "local-enumerator": [],
  "scoped-enumerator": ["Log.forms reads Log.args"],
  "using-enum": [],
  "local-function": [],
  "local-tag": [],
  "after-blocks": ["Log.forms writes Log.args"],
  "constructor-pack": ["Call.Call writes Call.args"],
};

const NESTING_EDGES: Record<string, string[]> = {
  enumerator: [],
  "named-enumerator": [],
  "scoped-member-enumerator": ["Out.Scoped.f reads Out.cap"],
  method: [],
  "method-template": [],
  "nested-type": [],
  alias: [],
  typedef: [],
  "base-member": [],
  using: [],
  conversion: ["Out.operator bool reads Out.cap"],
  friend: ["Out.Friend.f reads Out.plain"],
  outward: ["Out.Free.f reads Out.plain"],
  "class-parameter": ["Out.Keg.g reads Out.plain"],
  "out-of-line-parameter": ["Out.Barrel.f reads Out.plain"],
  apart: ["Out.Apart.f reads Out.plain"],
  "own-field": ["Out.Own.f reads Out.Own.later"],
  unnamed: [],
  "qualified-method": [],
  "this-enumerator": [],
  "past-enumerator": ["Derived.h reads Base.open"],
  "file-level": ["at_file_level reads Base.size"],
  "arrow-enumerator": [],
  "arrow-base": ["through reads Base.size"],
};

const UNKNOWN_EDGES: Record<string, string[]> = {
  "unknown-base": [],
  "macro-member": [],
  "macro-of-members": [],
  "macro-after": [],
  "macro-in-head": ["Deep.Marked.f reads Deep.Marked.cap"],
  "macro-before-base": ["Deep.Based.f reads Deep.Based.cap"],
  known: ["Deep.Known.f reads Deep.cap"],
  "macro-over-base": [],
  "macro-beside-base": ["Copied.f reads Deep.held"],
  "plain-over-base": ["Plain.f reads Deep.held"],
};

const BROKEN_EDGES: Record<string, string[]> = {
  pointer: ["Torn.pointer reads Torn.kept"],
  aligned: ["Torn.aligned reads Torn.kept"],
  valued: ["Torn.valued reads Torn.kept"],
  placeholder: ["Torn.placeholder reads Torn.kept"],
  array: ["Torn.array reads Torn.kept"],
  arrays: ["Torn.arrays reads Torn.kept"],
  "pointer-to-array": ["Torn.pointer_to_array reads Torn.kept"],
  condition: ["Torn.condition reads Torn.kept"],
  "after-block": ["Torn.block reads Torn.m"],
  size: ["Torn.sized reads Torn.kept", "Torn.sized reads Torn.m"],
  statements: ["Torn.statements reads Torn.m", "Torn.statements writes Torn.kept", "Torn.statements writes Torn.m"],
  "after-ended-macro": ["Torn.ended reads Torn.m", "Torn.ended writes Torn.m"],
  "after-value": ["Torn.unended writes Torn.m"],
};

const THROUGH_EDGES: Record<string, string[]> = {
  increment: ["Opt.increment reads Opt.r_"],
  decrement: ["Opt.decrement reads Opt.r_"],
  "decrement-bare": ["Opt.decrement_bare reads Opt.p_", "Opt.decrement_bare reads Opt.r_"],
  augment: ["Opt.augment reads Opt.r_"],
  parentheses: ["Opt.nested reads Opt.r_"],
  assign: ["Opt.assign reads Opt.p_", "Opt.assign reads Opt.r_"],
  dot: ["Opt.dot reads Opt.n_", "Opt.dot reads Opt.r_"],
  "dot-increment": ["Opt.dot_increment reads Opt.n_", "Opt.dot_increment reads Opt.r_"],
  own: ["Opt.own reads Opt.p_", "Opt.own reads Opt.r_"],
  "dot-own": ["Opt.dot_own reads Opt.n_", "Opt.dot_own reads Opt.r_"],
  object: ["Opt.object reads Opt.o_", "Opt.object reads Opt.p_"],
  repoint: ["Opt.repoint reads Opt.r_", "Opt.repoint writes Opt.r_"],
  chain: ["chain reads Opt.r_"],
  "chain-dot": ["chain_dot reads Opt.r_"],
  "chain-far": ["chain_far reads Opt.o_", "chain_far reads Opt.r_"],
  "chain-group": ["chain_group reads Opt.r_"],
  "chain-increment": ["chain_increment reads Opt.r_"],
  "group-increment": ["group_increment reads Opt.r_"],
  product: ["product reads Opt.n_", "product writes Cell.len"],
  local: [],
};

const DECLARED_C_EDGES: Record<string, string[]> = {
  "tag-in-parentheses": ["forms_of_c writes cup.count"],
  "array-and-pointer": ["forms_of_c reads cup.count", "forms_of_c writes cup.count"],
  "function-pointer": ["forms_of_c writes tin.count"],
  "file-variables": ["forms_of_c reads tin.id", "forms_of_c writes tin.count"],
  "old-style": ["old reads cup.count"],
};

const MEMBER_POINTERS_EDGES: Record<string, string[]> = {
  constructor: ["Slot.Slot writes Slot.method", "Slot.Slot writes Slot.object"],
  setter: ["Slot.set writes Slot.method"],
  "lambda-parameters": [],
  "prototype-parameter": ["Slot.prototype reads Slot.plain"],
  "before-declared": ["Slot.before reads Slot.plain"],
  "after-block-of-pointers": ["Slot.after reads Slot.plain"],
  "after-union": ["Slot.after_union writes Slot.plain"],
  "before-union": ["Slot.before_union writes Slot.plain"],
  "named-union": ["Slot.named_union writes Slot.plain"],
  "union-type": ["Slot.union_type writes Slot.plain"],
  product: ["Slot.product reads Slot.plain"],
  "returns-method-pointer": ["Slot.give reads Slot.method"],
  "returns-function-pointer": ["Slot.hand reads Slot.method"],
  "returns-member-pointer": [],
  "template-constructor": ["Bound.Bound writes Bound.handler", "Bound.Bound writes Bound.object"],
  "template-setter": ["Bound.set reads Bound.object"],
  "data-member-pointer": [],
  "data-member": ["Outside.Data.f reads Outside.kept"],
  "method-member": ["Outside.Method.f reads Outside.Method.m", "Outside.Method.f reads Outside.kept"],
  "typedef-member": ["Outside.Typed.f reads Outside.kept"],
  "class-template": ["Outside.Given.f reads Outside.kept"],
  "using-pair": ["Outside.Pair.f reads Outside.kept"],
};

for (const strategy of ["name-based", "type-based"] as const) {
  describe.skipIf(strategy === "type-based" && !HAS_CLANGD && !CLANGD_REQUIRED)(`${strategy} resolution`, () => {
    let db: Database;
    let rows: { file: string; line: number; text: string; strategy: string }[];

    beforeAll(async () => {
      db = openGraphDb(project, null);
      await buildLayer(db, project, git(project, "rev-parse", "HEAD"), strategy, { force: true, strategy });
      rows = db
        .query(
          `SELECT s.path AS file, e.line, s.qualified_name || CASE e.kind WHEN 'reads_field' THEN ' reads ' ELSE ' writes ' END || d.qualified_name AS text, e.strategy
             FROM edges e JOIN symbols s ON s.id = e.src_id JOIN symbols d ON d.id = e.dst_id
            WHERE e.layer = ? AND e.kind IN ('reads_field', 'writes_field') ORDER BY text`,
        )
        .all(strategy) as typeof rows;
    });
    afterAll(() => db.close());

    const at = (file: string, marker: string) => rows.filter((r) => r.file === file && r.line === lineOf(file, marker)).map((r) => r.text);

    for (const [file, edges] of [
      ["jar.c", C_EDGES],
      ["cart.cc", CPP_EDGES],
      ["cart.hpp", CPP_HEADER_EDGES],
      ["hiding.cc", HIDING_EDGES],
      ["nesting.cc", NESTING_EDGES],
      ["unknown.cc", UNKNOWN_EDGES],
      ["declared.c", DECLARED_C_EDGES],
      ["pointers.cc", MEMBER_POINTERS_EDGES],
      ["through.cc", THROUGH_EDGES],
      ["broken.cc", BROKEN_EDGES],
    ] as const) {
      test(`each access in ${file} links its field, and no other does`, () => {
        for (const [marker, expected] of Object.entries(edges)) expect({ marker, edges: at(file, marker) }).toEqual({ marker, edges: expected });
      });
    }

    for (const [place, forms] of [
      ["parameter", PARAMETER_FORMS],
      ["local", LOCAL_FORMS],
      ["head", HEAD_FORMS],
      ["template", TEMPLATE_FORMS],
    ] as const) {
      for (const [form, i] of number(forms)) {
        test(`the name of ${form} hides the field of its name (${place})`, () => {
          expect(at("declarators.cc", `${place}-${i}`)).toEqual([`Forms.${place}${i} reads Forms.kept`]);
        });
      }
    }

    test("a variable of C declared in parentheses after a type's name, or after a typedef a macro breaks, has the type clangd says", () => {
      for (const marker of ["name-in-parentheses", "pointer-in-parentheses", "pointer-to-array", "macro-in-typedef"])
        expect({ marker, edges: at("declared.c", marker) }).toEqual({ marker, edges: strategy === "type-based" ? ["forms_of_c writes cup.count"] : [] });
    });

    test("what a statement that may declare is given is clangd's to say", () => {
      const typed = strategy === "type-based";
      expect(at("unsure.cc", "call-of-call")).toEqual(typed ? ["Dial.call_of_call reads Dial.key_"] : []);
      expect(at("unsure.cc", "function-or-type")).toEqual(typed ? ["Dial.function_or_type reads Dial.lv"] : []);
    });

    test("code in an error among parameters hides no function it calls", () => {
      const calls = db
        .query("SELECT e.line FROM edges e JOIN symbols d ON d.id = e.dst_id WHERE e.layer = ? AND e.kind = 'calls' AND d.path = 'torn.cc' AND d.name = 'throw_system_error' ORDER BY e.line")
        .all(strategy) as { line: number }[];
      // clangd compiles no file the database leaves out.
      expect(calls.map((c) => c.line)).toEqual(strategy === "name-based" ? [5] : []);
    });

    test("an object and a pointer to a member are read in an access through them, which writes neither", () => {
      const object = ["Slot.call reads Slot.method", "Slot.call reads Slot.object"];
      expect(at("pointers.cc", "through-members")).toEqual(object);
      expect(at("pointers.cc", "write-through")).toEqual(["Slot.put reads Slot.object"]);
    });

    test("a member of what a pointer to a member gives is clangd's to say", () => {
      const written = strategy === "type-based" ? ["Opt.past writes Leaf.tip"] : [];
      expect(at("through.cc", "past").sort()).toEqual(["Opt.past reads Opt.l_", ...written].sort());
    });

    test("a pointer to a member function that returns a class is no field of the class by the rules alone", () => {
      expect(at("pointers.cc", "class-method-member")).toEqual(strategy === "type-based" ? ["Outside.Made.f reads Outside.kept"] : []);
    });

    test("what a call is given is read in the lambda around it, where no parameter has its name", () => {
      const edges = at("pointers.cc", "lambda-capture");
      expect(edges).toHaveLength(1);
      expect(edges[0]).toEndWith(" reads Slot.plain");
      // Three calls, and a cast in a longer expression, read the member.
      expect(at("pointers.cc", "calls")).toEqual(["Slot.calls reads Slot.plain"]);
    });

    test("an access in a lambda is the lambda's, as a call there is", () => {
      expect(at("cart.cc", "lambda")).toEqual(["function at line 15 reads shop.Cart.sum_"]);
    });

    test("what an init-capture is given, and what a loop goes over, is read outside what hides it", () => {
      expect(at("hiding.cc", "captured-member")).toHaveLength(1);
      expect(at("hiding.cc", "captured-member")[0]).toEndWith(" reads Log.args");
      expect(at("hiding.cc", "loop-over-member")).toContain("Log.forms reads Log.pairs");
    });

    test("a class whose base a template's parameter makes names nothing around it by the rules alone", () => {
      expect(at("nesting.cc", "dependent-base")).toEqual(strategy === "type-based" ? ["Out.Dependent.f reads Out.plain"] : []);
    });

    test("a type nothing proves makes no edge, though one field of the repo has the name", () => {
      expect(rows.filter((r) => r.file === "unproven.c")).toEqual([]);
    });

    test("a field behind a typedef of a pointer is clangd's to say", () => {
      expect(at("jar.c", "pointer-typedef")).toEqual(strategy === "type-based" ? ["typed reads jar.count"] : []);
    });

    test("a member of an object whose type has template arguments is clangd's to say", () => {
      expect(at("cart.cc", "template-object")).toEqual(strategy === "type-based" ? ["shop.kegs reads shop.Keg.level"] : []);
    });

    test("a member of a class that only a typedef names is clangd's to say", () => {
      expect(at("nesting.cc", "typedef-name")).toEqual(strategy === "type-based" ? ["Out.Given.f reads Out.Given.cap"] : []);
    });

    test("an edge says which strategy proved it", () => {
      // clangd compiles no file the database leaves out.
      const compiled = rows.filter((r) => !["unknown.cc", "broken.cc", "torn.cc"].includes(r.file));
      expect([...new Set(compiled.map((r) => r.strategy))]).toEqual([strategy]);
    });

    test("a field's card lists its readers and its writers apart", () => {
      const names = (list: readonly { qualifiedName: string }[]) => list.map((r) => r.qualifiedName).sort();
      const [jar] = lookupSymbol(db, strategy, "jar.count", "jar.h").cards;
      expect(names(jar!.fieldReaders)).toEqual(strategy === "type-based" ? ["forms", "typed"] : ["forms"]);
      expect(names(jar!.fieldWriters)).toEqual(["forms", "hidden", "made"]);
      const [cart] = lookupSymbol(db, strategy, "shop.Cart.mark", "cart.hpp").cards;
      expect(names(cart!.fieldReaders)).toEqual(["shop.Cart.add", "shop.outside"]);
      expect(names(cart!.fieldWriters)).toEqual(["shop.Cart.Cart"]);
    });
  });
}
