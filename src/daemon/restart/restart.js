const LIMIT = 9007199254740991;
const $S = { signal: true };
const $U = Object.freeze({ unit: true });
class $Float {
constructor(v) {
this.v = v;
}
}
class $List {
constructor(a, t) {
this.a = a;
this.t = t;
}
}
class $Range {
constructor(a, b) {
this._0 = a;
this._1 = b;
}
}
class $Stepped {}
class $Scalars {}
class $Fn {
constructor(u, n, name, c0, c1, c2, more) {
this.u = u;
this.n = n;
this.name = name;
this.c0 = c0;
this.c1 = c1;
this.c2 = c2;
this.more = more;
}
}
class $Partial {}
const $HOLE = { hole: true };
class $Tuple {}
class $T2 extends $Tuple {
constructor(a, b) {
super();
this._0 = a;
this._1 = b;
}
}
class $T3 extends $Tuple {
constructor(a, b, c) {
super();
this._0 = a;
this._1 = b;
this._2 = c;
}
}
class $TN extends $Tuple {
constructor(items) {
super();
for (let i = 0; i < items.length; i++) this["_" + i] = items[i];
this.size = items.length;
}
}
$T2.prototype.size = 2;
$T3.prototype.size = 3;
const tupleOf = (items) =>
items.length === 2
? new $T2(items[0], items[1])
: items.length === 3
? new $T3(items[0], items[1], items[2])
: items.length === 0
? $U
: new $TN(items);
class Ctor {
constructor(family, kind, tag, n) {
this.family = family;
this.kind = kind;
this.tag = tag;
this.n = n;
this.e = kind === F_ERROR;
}
}
const F_RESULT = 0;
const F_OPTION = 1;
const F_ERROR = 2;
const F_NAMED = 3;
class $V {}
class $V0 extends $V {
constructor(c) {
super();
this.k = c;
}
}
class $V1 extends $V {
constructor(c, a) {
super();
this.k = c;
this._0 = a;
}
}
class $V2 extends $V {
constructor(c, a, b) {
super();
this.k = c;
this._0 = a;
this._1 = b;
}
}
class $VN extends $V {
constructor(c, items) {
super();
this.k = c;
for (let i = 0; i < items.length; i++) this["_" + i] = items[i];
}
}
const ctors = new Map();
function $ctor(kind, family, tag, n) {
const key = kind + family + "\0" + tag;
let c = ctors.get(key);
if (c === undefined) {
c = new Ctor(family, kind, tag, n);
c.none = n === 0 ? new $V0(c) : undefined;
ctors.set(key, c);
}
return c;
}
const $OK = $ctor(F_RESULT, "Result", "Ok", 1);
const $ERR = $ctor(F_RESULT, "Result", "Err", 1);
const $SOME = $ctor(F_OPTION, "Option", "Some", 1);
const $NONE = $ctor(F_OPTION, "Option", "None", 0).none;
const $Ok = (v) => new $V1($OK, v);
const $Err = (v) => new $V1($ERR, v);
const $Some = (v) => new $V1($SOME, v);
const variant = (c, items) =>
items.length === 0
? c.none
: items.length === 1
? new $V1(c, items[0])
: items.length === 2
? new $V2(c, items[0], items[1])
: new $VN(c, items);
const $isErr = (v) => v instanceof $V && v.k.e;
const isVariantOf = (v, c) => v instanceof $V && v.k === c;
const isResult = (v) => v instanceof $V && v.k.kind === F_RESULT;
const $isInt = (v) => typeof v === "number" || typeof v === "bigint";
class $Rec {}
const shapes = new Map();
function $shape(...names) {
const key = names.join();
let made = shapes.get(key);
if (made === undefined) {
made = class extends $Rec {
constructor(...values) {
super();
for (let i = 0; i < names.length; i++) this["$" + names[i]] = values[i];
this.t = values[names.length];
}
};
$shaped(made, names);
}
return made;
}
function $shaped(made, names) {
made.prototype.names = names;
shapes.set(names.join(), made);
}
function recordOf(fields) {
const m = new Map();
for (const [name, v] of fields) m.set(name, v);
const names = [...m.keys()].sort(textOrder);
return new ($shape(...names))(...names.map((x) => m.get(x)), 0);
}
function extended(from, name) {
const steps = (from.steps ??= new Map());
let step = steps.get(name);
if (step === undefined) {
const { names } = from.prototype;
let at = 0;
while (at < names.length && textOrder(names[at], name) < 0) at++;
const has = names[at] === name;
step = { to: has ? from : $shape(...names.slice(0, at), name, ...names.slice(at)), at, has };
steps.set(name, step);
}
return step;
}
function $spread(parts) {
let to = null;
let values = [];
const set = (name, v) => {
const step = extended(to, name);
to = step.to;
values.splice(step.at, step.has ? 1 : 0, v);
};
for (const [name, v, site] of parts) {
if (name === null && !(v instanceof $Rec))
throw trap("type-mismatch", `Only a record can be spread, got ${show(v)}`, site);
if (to === null) {
to = name === null ? v.constructor : $shape();
if (name === null) {
values = v.names.map((x) => v["$" + x]);
continue;
}
}
if (name !== null) set(name, v);
else for (const x of v.names) set(x, v["$" + x]);
}
return new to(...values, 0);
}
const $int = (b) => (b >= -9007199254740991n && b <= 9007199254740991n ? Number(b) : b);
function numbers(op, a, b, site) {
if ($isInt(a) && $isInt(b)) {
const x = BigInt(a);
const y = BigInt(b);
switch (op) {
case "+":
return $int(x + y);
case "-":
return $int(x - y);
case "*":
return $int(x * y);
}
if (y === 0n) throw trap("division-by-zero", `Division by zero in ${op}`, site);
return $int(op === "/" ? x / y : x % y);
}
if (a instanceof $Float && b instanceof $Float && op !== "%") {
if (op === "/" && b.v === 0) throw trap("division-by-zero", "Division by zero in /", site);
const x = op === "+" ? a.v + b.v : op === "-" ? a.v - b.v : op === "*" ? a.v * b.v : a.v / b.v;
if (!Number.isFinite(x)) throw trap("float-overflow", `${op} overflowed the Float range`, site);
return new $Float(x);
}
if (a instanceof $Float && b instanceof $Float)
throw trap("type-mismatch", "% expects Int operands", site);
throw trap("type-mismatch", `${op} expects Int operands, got ${show(a)} and ${show(b)}`, site);
}
function textOrder(a, b) {
const n = Math.min(a.length, b.length);
for (let i = 0; i < n; i++) {
const x = a.charCodeAt(i);
const y = b.charCodeAt(i);
if (x !== y)
return (
(x >= 0xd800 && x <= 0xdfff ? x + 0x10000 : x) -
(y >= 0xd800 && y <= 0xdfff ? y + 0x10000 : y)
);
}
return a.length - b.length;
}
const $ = {
add: (a, b, site) => numbers("+", a, b, site),
sub: (a, b, site) => numbers("-", a, b, site),
div: (a, b, site) => numbers("/", a, b, site),
rem: (a, b, site) => numbers("%", a, b, site),
lt(a, b, site) {
if ($isInt(a) && $isInt(b)) return a < b;
if (a instanceof $Float && b instanceof $Float) return a.v < b.v;
if (typeof a === "string" && typeof b === "string") return textOrder(a, b) < 0;
throw trap("type-mismatch", `< expects Int operands, got ${show(a)} and ${show(b)}`, site);
},
gt(a, b, site) {
if ($isInt(a) && $isInt(b)) return a > b;
if (a instanceof $Float && b instanceof $Float) return a.v > b.v;
if (typeof a === "string" && typeof b === "string") return textOrder(a, b) > 0;
throw trap("type-mismatch", `> expects Int operands, got ${show(a)} and ${show(b)}`, site);
},
eq: (a, b, site) => equal(a, b, "==", site),
};
const FIXED = {
Int8: 8,
Int16: 16,
Int32: 32,
Int64: 64,
UInt8: -8,
UInt16: -16,
UInt32: -32,
UInt64: -64,
};
const lowest = (w) => (w < 0 ? 0n : -(1n << BigInt(w - 1)));
const highest = (w) => (w < 0 ? (1n << BigInt(-w)) - 1n : (1n << BigInt(w - 1)) - 1n);
const holds = (w, v) => v >= lowest(w) && v <= highest(w);
const written = (name) => (name.startsWith("machine ") ? name.slice(8) : name);
const theMachine = (name) => `machine ${written(name)}`;
const theImpl = (name) => (name.startsWith("impl ") ? name.replace(/#.*$/, "") : `impl ${name}`);
function comparable(root) {
if (typeof root !== "object") return true;
const work = [root];
while (work.length > 0) {
const v = work.pop();
if (typeof v !== "object" || v === $U || v instanceof $Float || v instanceof $Range) continue;
if (v instanceof $List) {
for (const x of v.a) {
if (typeof x === "object") work.push(x);
}
} else if (v instanceof $V) for (let i = 0; i < v.k.n; i++) work.push(v["_" + i]);
else if (v instanceof $Tuple) for (let i = 0; i < v.size; i++) work.push(v["_" + i]);
else if (v instanceof $Rec) for (const x of v.names) work.push(v["$" + x]);
else return false;
}
return true;
}
function $same(a0, b0) {
const work = [a0, b0];
while (work.length > 0) {
const b = work.pop();
const a = work.pop();
if (typeof a !== "object" || typeof b !== "object") {
if (a !== b) return false;
} else if (a instanceof $V) {
if (!(b instanceof $V) || a.k !== b.k) return false;
for (let i = 0; i < a.k.n; i++) work.push(a["_" + i], b["_" + i]);
} else if (a instanceof $Tuple) {
if (!(b instanceof $Tuple) || a.size !== b.size) return false;
for (let i = 0; i < a.size; i++) work.push(a["_" + i], b["_" + i]);
} else if (a instanceof $List) {
if (!(b instanceof $List) || a.a.length !== b.a.length) return false;
for (let i = 0; i < a.a.length; i++) {
const x = a.a[i];
const y = b.a[i];
if (typeof x === "object") work.push(x, y);
else if (x !== y) return false;
}
} else if (a instanceof $Float) {
if (!(b instanceof $Float) || a.v !== b.v) return false;
} else if (a instanceof $Range) {
if (!(b instanceof $Range) || a._0 !== b._0 || a._1 !== b._1) return false;
} else if (a instanceof $Rec) {
if (!(b instanceof $Rec) || a.names !== b.names) return false;
for (const x of a.names) work.push(a["$" + x], b["$" + x]);
} else if (a !== b) return false;
}
return true;
}
function equal(a, b, op, site) {
if (!comparable(a) || !comparable(b))
throw trap("not-comparable", `Cannot compare ${show(a)} and ${show(b)} with ${op}`, site);
return $same(a, b);
}
$.ne = (a, b, site) => !equal(a, b, "!=", site);
function sourceName(name) {
const from = name.startsWith("#") ? 1 : 0;
const to = name.indexOf("@");
return name.slice(from, to < from ? undefined : to);
}
function showFloat(x) {
if (Number.isNaN(x)) return "NaN";
if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf";
if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
const abs = Math.abs(x);
if (abs >= 1e-4 && abs < 1e16) {
const text = roundedUp(String(x), x);
return text.includes(".") ? text : text + ".0";
}
const [digits, exponent] = x.toExponential().split("e");
return `${roundedUp(digits, x, Number(exponent))}e${Number(exponent)}`;
}
function roundedUp(text, x, exponent = 0) {
const digits = text.replace(/^-?[0.]*|\./g, "");
if (digits.length < 14 || text.endsWith("9")) return text;
const at = text.indexOf(".");
const p = exponent - (at < 0 ? 0 : text.length - at - 1) - 1;
if (p > 24 || p < -60) return text;
let a = BigInt(digits) * 10n + 5n;
let [b, e] = parts(Math.abs(x));
if (p >= 0) a *= 10n ** BigInt(p);
else b *= 10n ** BigInt(-p);
if (e >= 0) b <<= BigInt(e);
else a <<= BigInt(-e);
return a === b ? text.slice(0, -1) + (Number(text.at(-1)) + 1) : text;
}
function parts(x) {
const bits = new BigUint64Array(new Float64Array([x]).buffer)[0];
const field = Number(bits >> 52n);
const m = bits & 0xfffffffffffffn;
return field === 0 ? [m, -1074] : [m | 0x10000000000000n, field - 1075];
}
class Text {
constructor(text) {
this.text = text;
}
}
function textOf(root, part) {
let out = "";
const work = [root];
const put = (open, items, close, names) => {
out += open;
work.push(new Text(close));
for (let i = items.length - 1; i >= 0; i--) {
work.push(items[i]);
const before = (i > 0 ? ", " : "") + (names === undefined ? "" : `${names[i]}: `);
if (before !== "") work.push(new Text(before));
}
return "";
};
while (work.length > 0) {
const v = work.pop();
const text = v instanceof Text ? v.text : part(v, put);
out += text;
}
return out;
}
const show = (root) => textOf(root, showPart);
function showPart(v, put) {
const fields = (n) => Array.from({ length: n }, (_, i) => v["_" + i]);
if (typeof v === "string") return quote(v);
if (typeof v !== "object") return String(v);
if (v === $U) return "()";
if (v instanceof $V)
return v.k.n > 0 ? put(`${sourceName(v.k.tag)}(`, fields(v.k.n), ")") : sourceName(v.k.tag);
if (v instanceof $Tuple) return put("(", fields(v.size), ")");
if (v instanceof $List) return put("[", v.a, "]");
if (v instanceof $Rec) {
if (v.names.length === 0) return "{}";
const values = v.names.map((name) => v["$" + name]);
return put("{ ", values, " }", v.names);
}
if (v instanceof $Float) return showFloat(v.v);
if (v instanceof $Range) return `${v._0}..${v._1}`;
if (v instanceof $Stepped) return `Range.by(${v._0}..${v._1}, ${v._2})`;
if (v instanceof $Scalars) return `String.scalars(${quote(v._0)})`;
if (v instanceof $Fn) return v.name === "" ? "<closure>" : `<fn ${sourceName(v.name)}>`;
if (v instanceof $Partial) return "<partial>";
if (v instanceof Ctor) return `<constructor ${sourceName(v.tag)}>`;
if (v instanceof Builtin) return `<fn ${v.name}>`;
if (v instanceof Effect) return `<effect ${v.name}>`;
if (v instanceof Def) return `<${theImpl(written(v.name))}>`;
if (v instanceof Config) return `<${theImpl(written(v.def.name))}>`;
if (v instanceof Installation) return `<installation ${written(v.def.name)}>`;
if (v instanceof Cell) return "<recursive evidence>";
if (v instanceof Resume) return "<resume>";
if (v instanceof OpRef) return `<op constructor ${v.effect.name}.${v.effect.ops[v.op].name}>`;
if (v instanceof Request)
return put(`<request ${v.effect.name}.${v.effect.ops[v.op].name}(`, v.args, ")>");
return "<internal object>";
}
const quote = (s) => JSON.stringify(s);
const $text = (v) => (typeof v === "string" ? v : typeof v === "number" ? "" + v : show(v));
function position(i, n) {
return typeof i === "number" && i >= 0 && i < n ? i : n;
}
function checked(list, i, site) {
if (!$isInt(i)) throw trap("type-mismatch", `A list index must be an Int, got ${show(i)}`, site);
const n = list.a.length;
const p = position(i, n);
if (p === n)
throw trap("index-out-of-range", `Index ${i} is out of range for a list of length ${n}`, site);
return p;
}
function $field(r, name, site) {
if (!(r instanceof $Rec))
throw trap("type-mismatch", `Cannot read .${name} from ${show(r)}`, site);
const v = r["$" + name];
if (v === undefined) throw trap("type-mismatch", `${show(r)} has no field ${name}`, site);
return v;
}
const $noMatch = (v, what, site) =>
trap(
"non-exhaustive",
`Defect: ${what === "match" ? `no match arm covers ${show(v)}` : `the ${what} pattern does not match ${show(v)}`}`,
site,
);
function $notBool(v, what, site) {
throw trap(
"type-mismatch",
what === "&&" || what === "||"
? `${what} expects Bool operands`
: `${what} must be a Bool, got ${show(v)}`,
site,
);
}
function $at(root, path, site, at) {
let cur = root;
for (const step of path) {
if (typeof step === "string") {
$field(cur, step, site);
at.push("$" + step);
cur = cur["$" + step];
} else {
if (!(cur instanceof $List))
throw trap("type-mismatch", `Cannot index ${show(cur)}; only a List is indexable`, step[1]);
const p = checked(cur, step[0], step[1]);
at.push(p);
cur = cur.a[p];
}
}
return cur;
}
function checkJoined(parts, site) {
let total = 0;
for (let i = 0; i < parts.length; i += 2) {
const v = parts[i];
if (parts[i + 1] < 0) total++;
else if (v instanceof $List) total += v.a.length;
else
throw trap(
"type-mismatch",
`Only a List can be spread into a list, got ${show(v)}`,
parts[i + 1],
);
}
if (total > $most)
throw trap(
"list-limit",
`A list of ${total} items exceeds the run's limit of ${$most} list items`,
site,
);
}
function addParts(into, parts, i) {
for (; i < parts.length; i += 2) {
const v = parts[i];
if (parts[i + 1] < 0) into.push(v);
else for (let j = 0, n = v.a.length; j < n; j++) into.push(v.a[j]);
}
return into;
}
function $join(parts, site) {
checkJoined(parts, site);
return new $List(itemsOf(parts), 0);
}
const itemsOf = (parts) =>
parts[1] < 0 ? addParts([], parts, 0) : parts[0].a.concat(addParts([], parts, 2));
let $tokens = 0;
let $loans = 0;
let $most = Infinity;
const $keeps = (v) => {
const held = v instanceof $V1 ? v._0 : v;
return (held instanceof $List || held instanceof $Rec) && held.t > $loans;
};
function add(a, b) {
const t = typeof a === "number" && typeof b === "number" ? a + b : NaN;
return t <= LIMIT && t >= -LIMIT ? t : numbers("+", a, b, -1);
}
const FUN = 1;
const BODY = 2;
const SETUP = 10;
const REBIND = 11;
const OWNER = 12;
const PROMPT = 13;
const CLAUSE = 14;
const COMPLETION = 15;
const EACH = 20;
const ACQUIRE = 22;
const BRACKET = 23;
const RELEASE = 24;
const UNWOUND = 25;
const TASK_SCOPE = 26;
const TASK_BASE = 27;
const ACTOR = 29;
const isUnit = (f) => f.kind <= BODY;
const isHandling = (f) => f.kind >= SETUP && f.kind <= COMPLETION;
const RUN = 0;
const RETURN = 1;
const FAIL = 2;
const TRANSFER = 3;
const STOPPED = 4;
const ACT = 5;
const TR_RETURN = 2;
const TR_EXIT = 3;
const TR_DISCARD = 4;
const TR_CANCEL = 5;
const TR_DEFECT = 6;
const TR_LOOP = 8;
const SIG_ACT = 0;
const SIG_ERROR = 1;
const SIG_MODE = 2;
const SIG_RAISE = 3;
const DEEP = 600;
let $D = DEEP;
let $F = Infinity;
class Trap {
constructor(phase, code, message, site) {
this.phase = phase;
this.code = code;
this.message = message;
this.site = site;
}
}
const trap = (code, message, site) => new Trap("runtime", code, message, site);
const internal = (message) => trap("internal", `Internal error: ${message}`, -1);
let M = null;
class Run {
constructor(limits) {
this.max_frames = limits.maxFrames ?? 2097152;
this.max_items = limits.maxListItems ?? 16777216;
this.mode = STOPPED;
this.entry = null;
this.val = $U;
this.k = null;
this.depth = 0;
this.ctx = null;
this.prompt = null;
this.t_kind = 0;
this.t_val = $U;
this.t_id = 0;
this.t_to = null;
this.sig = 0;
this.act = null;
this.frames = [];
this.boundaries = 0;
this.pending = null;
this.cancel_requested = false;
this.cancelled = false;
this.paused = false;
this.causes = [];
this.defect = null;
this.defects = [];
this.sched = null;
this.trace = null;
}
}
function wait(act) {
M.sig = SIG_ACT;
M.act = act;
return $S;
}
function $ret(v) {
if (!$isErr(v)) return v;
M.sig = SIG_ERROR;
M.val = v;
return $S;
}
const $caught = () => M.sig === SIG_ERROR || M.sig === SIG_RAISE;
function $tail() {
if ($caught()) return $Err(M.val);
if (M.sig === SIG_ACT) M.frames[M.frames.length - 1].forward = true;
return $S;
}
const $tailBody = () => ($caught() ? $fail(M.val, null) : $S);
function $keep(kind, u, pc, v, anchor, around = null) {
if (M.sig === SIG_ACT) {
M.frames.push({ kind, b: null, u, pc, v, anchor, capture: undefined, forward: false });
return $S;
}
if (!$caught()) return $S;
return kind === FUN ? $Err(M.val) : $fail(M.val, around);
}
function $deep(kind, u, v) {
if ($F < 0) $tick();
else wait(go);
return $keep(kind, u, 0, v, null);
}
const go = () => {
M.mode = RUN;
};
const $tick = () => wait(rest);
const rest = () => {
M.mode = RUN;
M.paused = true;
};
function $fail(e, anchor) {
M.sig = SIG_MODE;
M.mode = FAIL;
M.val = e;
M.t_to = anchor;
return $S;
}
function $return(v, anchor) {
M.sig = SIG_MODE;
transfer(TR_RETURN, v, 0);
M.t_to = anchor;
return $S;
}
function push(f) {
f.b = M.k;
M.k = f;
M.depth++;
}
function pop() {
const f = M.k;
M.k = f.b;
M.depth--;
return f;
}
function give(v) {
M.mode = RETURN;
M.val = v;
}
function failWith(e) {
M.mode = FAIL;
M.val = e;
M.t_to = null;
}
function giveChecked(v, capture) {
M.val = v;
M.mode = !capture && $isErr(v) ? FAIL : RETURN;
if (M.mode === FAIL) M.t_to = null;
}
function transfer(kind, v, id) {
M.mode = TRANSFER;
M.t_kind = kind;
M.t_val = v;
M.t_id = id;
M.t_to = null;
}
function place(frames) {
for (let i = frames.length; i-- > 0;) {
const f = frames[i];
if (f instanceof Opened) f.place();
else push(f);
}
frames.length = 0;
}
function settle(r, capture, forward) {
if (r !== $S) return give(r);
if (M.sig === SIG_MODE) return;
if (M.sig === SIG_ERROR) {
if (forward) return give($Err(M.val));
return capture ? give(M.val) : failWith(M.val);
}
const frames = M.frames;
let i = frames.length;
if (i > 0) {
frames[i - 1].capture = capture;
if (forward) frames[i - 1].forward = true;
place(frames);
if (M.depth > M.max_frames)
throw trap(
"frame-limit",
`Recursion too deep: the run exceeded its limit of ${M.max_frames} frames`,
-1,
);
}
M.mode = ACT;
}
function enter(v, how) {
for (;;) {
const f = pop();
if (how !== 0) {
M.sig = how;
M.val = v;
v = $S;
}
const r = f.u(f, v);
if (f.kind === BODY) return settle(r, false, false);
if (r !== $S || M.sig !== SIG_ERROR || f.capture !== undefined || f.forward)
return settle(r, f.capture, f.forward);
v = M.val;
how = SIG_ERROR;
}
}
const PAUSED = 0;
const DONE = 1;
const SUSPENDED = 2;
const CANCELLED = 3;
const FAILED = 4;
function drive() {
if (M.pending !== null && M.sched === null) return SUSPENDED;
for (;;) {
try {
return burst();
} catch (e) {
if (!(e instanceof Trap)) throw e;
place(M.frames);
M.defect = e;
if (!unwindsDefect(e)) {
return FAILED;
}
M.defect = null;
M.defects.push(e);
transfer(TR_DEFECT, $U, M.defects.length - 1);
}
}
}
function burst() {
for (;;) {
switch (M.mode) {
case RUN:
if (M.entry !== null) {
const start = M.entry;
M.entry = null;
start();
} else enter($U, 0);
break;
case RETURN: {
const f = M.k;
if (f === null) {
return M.cancelled ? CANCELLED : DONE;
}
if (isUnit(f)) enter(M.val, 0);
else if (f.kind >= EACH) resumeBuiltin(f);
else resumeHandler(f);
break;
}
case FAIL:
unwind();
break;
case TRANSFER:
leave();
break;
case ACT:
M.mode = STOPPED;
M.act();
break;
default:
if (!betweenTurns()) throw internal("the run has ended");
}
if (M.pending !== null) {
if (M.sched === null) return SUSPENDED;
}
if (M.paused || (M.trace !== null && M.trace.events.length > 0)) {
M.paused = false;
return PAUSED;
}
}
}
function unwindsDefect(e) {
if (e.code === "internal") return false;
for (let f = M.k; f !== null; f = f.b) {
if (
f.kind === BRACKET ||
f.kind === RELEASE ||
f.kind === TASK_SCOPE ||
f.kind === TASK_BASE ||
isHandling(f)
)
return true;
}
return false;
}
function unwind() {
while (M.k !== null) {
const f = M.k;
if (isUnit(f)) {
if (M.t_to !== null) {
if (f.anchor === M.t_to) M.t_to = null;
else {
pop();
continue;
}
}
return enter(M.val, SIG_RAISE);
}
if (isHandling(f)) {
if (unwindHandler(f)) return;
continue;
}
pop();
}
throw internal("an expected error escaped its function");
}
function leave() {
while (M.k !== null) {
const f = M.k;
const t = M.t_kind;
if (M.t_to !== null && f.anchor === M.t_to && isUnit(f)) {
M.t_to = null;
if (t === TR_LOOP) {
f.pc = M.t_id;
return enter(M.t_val, 0);
}
}
if (f.kind === UNWOUND && t === TR_DISCARD) {
pop();
return proceed(f.next);
}
if (f.kind === FUN && t === TR_RETURN && M.t_to === null) {
pop();
const v = M.t_val;
if (!$isErr(v) || f.capture) return give(v);
if (f.forward) return give($Err(v));
if (f.capture === undefined) return enter(v, SIG_ERROR);
return failWith(v);
}
if (f.kind === CLAUSE && t === TR_RETURN && M.t_to === null && f.inst.def.machine)
return giveChecked(M.t_val, false);
if (isHandling(f)) {
if (abandonHandler(f)) return;
continue;
}
pop();
}
const t = M.t_kind;
if (t === TR_DEFECT) throw M.defects[M.t_id];
if (t === TR_CANCEL) {
M.cancelled = true;
return give($U);
}
if (t === TR_EXIT) {
throw trap(
"control",
"exit was called outside its boundary: the boundary has completed, or is suspended in a continuation the exit cannot reach",
-1,
);
}
throw internal("a control transfer has no target");
}
class Builtin {
constructor(what, name, n, id) {
this.what = what;
this.name = name;
this.n = n;
this.id = id;
}
}
const $b = {
str_find: new Builtin("str_find", "String.find", 2),
str_join: new Builtin("str_join", "String.join", 2),
};
function $call(d, f, args, site, capture) {
while (f instanceof $Partial) {
if (args.length !== f.holes)
throw trap(
"arity-mismatch",
`partial expects ${f.holes} argument(s), got ${args.length}`,
site,
);
let next = 0;
const given = args;
args = f.args.map((x) => (x === $HOLE ? given[next++] : x));
f = f.f;
}
if (f instanceof $Fn) {
if (args.length !== f.n)
throw trap(
"arity-mismatch",
`${f.name === "" ? "closure" : f.name} expects ${f.n} argument(s), got ${args.length}`,
site,
);
return f.u(d, f, ...args);
}
if (f instanceof Ctor) return $ret(construct(f, args, site));
if (f instanceof Builtin) return builtin(d, f, args, site, capture);
if (f instanceof Def) {
if (args.length !== f.params)
throw trap("arity-mismatch", `${f.name} expects ${f.params} configuration argument(s)`, site);
return new Config(f, args);
}
if (f instanceof OpRef) {
const op = f.effect.ops[f.op];
if (args.length !== op.n)
throw trap(
"arity-mismatch",
`${f.effect.name}.${op.name} expects ${op.n} argument(s), got ${args.length}`,
site,
);
if (f.build) return new Request(f.effect, f.op, args);
return ask(d, f.effect, f.op, f.target, args, site, capture);
}
throw trap("not-callable", `${show(f)} is not callable`, site);
}
const call = (f, args, site, capture) => settle($call(0, f, args, site, capture), capture, false);
function construct(c, args, site) {
if (args.length !== c.n)
throw trap("arity-mismatch", `${c.tag} expects ${c.n} field(s), got ${args.length}`, site);
if (c === $ERR && !$isErr(args[0]))
throw trap("err-operand", "Err expects a declared error", site);
return variant(c, args);
}
const NX_VALUE = 0;
const NX_GIVE = 1;
const NX_RUN = 2;
const NX_TRANSFER = 3;
const NX_FAIL = 4;
function proceed(n) {
switch (n.kind) {
case NX_VALUE:
return give(n.a);
case NX_GIVE:
M.ctx = n.c;
return giveChecked(n.a, n.b);
case NX_RUN:
M.ctx = n.c;
if (M.trace !== null) M.trace.span = n.b;
M.mode = RUN;
return;
case NX_TRANSFER:
transfer(n.a, n.b, n.c);
M.t_to = n.d;
return;
default:
failWith(n.a);
M.t_to = n.b;
}
}
const going = () => ({ kind: NX_TRANSFER, a: M.t_kind, b: M.t_val, c: M.t_id, d: M.t_to });
function builtin(d, f, args, site, capture) {
if (f.what === "task" || f.what === "task scope")
throw trap("not-callable", `${f.name} is not callable`, site);
if (args.length !== f.n)
throw trap("arity-mismatch", `${f.name} expects ${f.n} argument(s), got ${args.length}`, site);
const [a, b] = args;
switch (f.what) {
case "str_find": {
const at = $strText(f, a, site).indexOf($strText(f, b, site));
return at < 0 ? $NONE : $Some($strLength(a, at));
}
case "str_join":
return $strJoin(a, b, site);
}
throw internal("an unknown builtin");
}
function $strText(f, a, site) {
if (typeof a !== "string")
throw trap("type-mismatch", `${f.name} expects a String, got ${show(a)}`, site);
return a;
}
function $strLength(s, end) {
let n = end;
for (let i = 1; i < end; i++) {
const u = s.charCodeAt(i);
if (u >= 0xdc00 && u <= 0xdfff && s.charCodeAt(i - 1) >>> 10 === 0x36) n--;
}
return n;
}
function $strJoin(parts, separator, site) {
if (!(parts instanceof $List) || typeof separator !== "string")
throw trap(
"type-mismatch",
`String.join expects a List and a String, got ${show(parts)} and ${show(separator)}`,
site,
);
for (const part of parts.a)
if (typeof part !== "string")
throw trap(
"type-mismatch",
`String.join expects a List of String, got ${show(part)} in it`,
site,
);
return parts.a.join(separator);
}
function resumeBuiltin(f) {
const v = M.val;
switch (f.kind) {
case UNWOUND:
pop();
return proceed(f.next);
}
throw internal(`a frame of kind ${f.kind} received a value`);
}
class Effect {
constructor(name, ops, includes, hostOnly, wait) {
this.name = name;
this.ops = ops;
this.includes = includes;
this.hostOnly = hostOnly;
this.wait = wait;
}
}
const $effect = (name, ops, includes, hostOnly) => new Effect(name, ops, includes, hostOnly, false);
const opNamed = (effect, name) => effect.ops.findIndex((o) => o.name === name);
class Def {
constructor(d) {
this.name = d.name;
this.effect = d.effect;
this.params = d.params;
this.setup = d.setup;
this.clauses = d.clauses;
this.done = d.done ?? null;
this.machine = d.machine ?? false;
this.states = d.states ?? null;
this.canonical = d.canonical ?? false;
this.direct = d.direct;
this.explicit = d.explicit ?? false;
}
}
const $def = (d) => new Def(d);
class Config {
constructor(def, args) {
this.def = def;
this.args = args;
}
}
class Installation {
constructor(def, env, outer, state) {
this.def = def;
this.env = env;
this.outer = outer;
this.active = true;
this.state = state;
this.calls = null;
}
}
class Cell {
constructor() {
this.inst = null;
}
}
class OpRef {
constructor(effect, op, target, build) {
this.effect = effect;
this.op = op;
this.target = target;
this.build = build;
}
}
class Request {
constructor(effect, op, args) {
this.effect = effect;
this.op = op;
this.args = args;
}
}
class Resume {}
const LIVE = 0;
const RESUMED = 1;
const DISCARDED = 2;
const link = (inst, only, parent) => ({ inst, only, parent, rec: null, cell: null });
const isHandler = (v) =>
v instanceof Effect ||
v instanceof Def ||
v instanceof OpRef ||
v instanceof Installation ||
v instanceof Config ||
v instanceof Request ||
v instanceof Resume ||
v instanceof Cell;
const provides = (effect, name) => effect.name === name || effect.includes.includes(name);
function resolveLink(name) {
for (let l = M.ctx; l !== null; l = l.parent) {
if (l.only !== null) {
if (l.only === name) return l;
} else if (l.inst !== null && provides(l.inst.def.effect, name)) return l;
}
return null;
}
function linkInstallation(l) {
if (l === null) return null;
if (l.rec === null) return l.inst;
const i = l.cell.inst;
return i === null || !i.active ? null : i;
}
function resolveDeferred(v) {
if (!(v instanceof Cell)) return v;
if (v.inst === null || !v.inst.active)
throw trap("inactive-installation", "Recursive evidence is no longer active", -1);
return v.inst;
}
function $given(d, v0, body, env, alias, only, site) {
if (d >= $D || M.trace !== null) return wait(() => install(v0, body, env, alias, only, site));
const def = configDef(v0);
if (def === null) return rebind(d, v0, body, env, alias, only, site);
const { ctx, prompt, frames } = M;
let opened = { kind: SETUP, site, body, env, alias, def };
try {
const ready =
v0 instanceof Config ? def.setup(d + 3, null, ...v0.args) : def.setup(d + 3, null);
if (ready === $S) return later(opened);
opened = null;
checkStates(def, ready, site);
const inst = new Installation(def, ready.env, ctx, ready.state);
const p = { kind: PROMPT, inst, ctx, capture: true, below: prompt, depth: 0, span: 0 };
opened = new Installed(inst, link(inst, null, ctx), p);
M.ctx = opened.ctx;
M.prompt = p;
fillSlots(inst, alias);
let r = body(d + 3, env, inst);
M.ctx = ctx;
M.prompt = prompt;
if (r === $S) return later(opened);
inst.active = false;
if (def.done === null) return r;
opened = { kind: COMPLETION, capture: true };
r = def.done(d + 3, ready.env, r);
return r === $S ? later(opened) : r;
} catch (e) {
M.ctx = ctx;
M.prompt = prompt;
if (opened !== null) frames.push(opened);
throw e;
}
}
function rebind(d, v0, body, env, alias, only, site) {
const v = resolveDeferred(v0);
const l = rebound(v, alias, only, site);
if (l === null) return wait(() => install(v, body, env, alias, only, site));
const { ctx, frames } = M;
M.ctx = l;
try {
const r = body(d + 3, env, v);
M.ctx = ctx;
return r === $S ? later(new Rebound(l, ctx)) : r;
} catch (e) {
M.ctx = ctx;
frames.push(new Rebound(l, ctx));
throw e;
}
}
class Opened {}
class Installed extends Opened {
constructor(inst, ctx, prompt) {
super();
this.inst = inst;
this.ctx = ctx;
this.prompt = prompt;
}
place() {
M.ctx = this.ctx;
push({ kind: OWNER, inst: this.inst });
this.prompt.depth = M.depth;
push(this.prompt);
M.prompt = this.prompt;
}
}
class Rebound extends Opened {
constructor(ctx, outer) {
super();
this.ctx = ctx;
this.outer = outer;
}
place() {
push({ kind: REBIND, ctx: this.outer });
M.ctx = this.ctx;
}
}
class Answering extends Opened {
constructor(inst, prompt, op, args, site, capture) {
super();
this.inst = inst;
this.prompt = prompt;
this.op = op;
this.args = args;
this.site = site;
this.capture = capture;
}
place() {
openClause(this.inst, this.prompt, this.op, this.args, this.site, this.capture);
}
}
function later(opened) {
const { frames, sig, val, mode, t_kind, t_val, t_id, t_to } = M;
if (sig === SIG_ACT) {
if (frames.length > 0) frames[frames.length - 1].capture = false;
frames.push(opened);
return $S;
}
frames.push(opened);
return wait(() => {
M.sig = sig;
M.val = val;
M.mode = mode;
M.t_kind = t_kind;
M.t_val = t_val;
M.t_id = t_id;
M.t_to = t_to;
settle($S, false, false);
});
}
function install(v0, body, env, alias, only, site) {
const v = resolveDeferred(v0);
const l = rebound(v, alias, only, site);
if (l !== null) {
push({ kind: REBIND, ctx: M.ctx });
M.ctx = l;
return enterBody(body, env, v);
}
const def = configDef(v);
if (def === null)
throw trap(
"type-mismatch",
"given expects a configured implementation or live reference",
site,
);
push({ kind: SETUP, site, body, env, alias, def });
runSetup(v);
}
function rebound(v, alias, only, site) {
if (v instanceof Effect && v.hostOnly) {
let l = M.ctx;
for (const name of only !== null ? [only] : [v.name, ...v.includes]) {
l = link(null, name, l);
l.cell = v;
}
return l;
}
if (v instanceof Installation) {
if (!v.active) throw trap("inactive-installation", "Installation is no longer active", site);
fillSlots(v, alias);
return link(v, only, M.ctx);
}
if (v !== $U || only === null) return null;
const l = link(null, only, M.ctx);
if (alias !== null) {
l.rec = alias;
l.cell = new Cell();
}
return l;
}
const configDef = (config) =>
config instanceof Config
? config.def
: config instanceof Def && config.params === 0
? config
: null;
function runSetup(config) {
const def = configDef(config);
settle(def.setup(0, null, ...(config instanceof Config ? config.args : [])), false, false);
}
const $ready = (env, state) => ({ env, state });
function installed(f, ready) {
pop();
const { def } = f;
checkStates(def, ready, f.site);
const outer = M.ctx;
const inst = new Installation(def, ready.env, outer, ready.state);
M.ctx = link(inst, null, outer);
push({ kind: OWNER, inst });
const p = {
kind: PROMPT,
inst,
ctx: outer,
capture: true,
below: M.prompt,
depth: M.depth,
span: M.trace === null ? 0 : M.trace.span,
};
push(p);
M.prompt = p;
fillSlots(inst, f.alias);
enterBody(f.body, f.env, inst);
}
function checkStates(def, ready, site) {
if (!def.machine || isState(def, ready.state)) return;
throw trap(
"type-mismatch",
`${theMachine(def.name)}: initial must be one of its states, got ${show(ready.state)}`,
site,
);
}
const isState = (def, v) => def.states === null || (v instanceof $V && v.k.family === def.states);
function fillSlots(inst, alias) {
if (alias === null || !inst.def.canonical) return;
for (let l = inst.outer; l !== null; l = l.parent) {
if (l.rec === alias && l.cell.inst === null) l.cell.inst = inst;
}
}
const enterBody = (body, env, v) => settle(body(0, env, v), false, false);
function $member(d, v0, name, build, site) {
const v = resolveDeferred(v0);
let effect;
let target = null;
if (v instanceof Effect) effect = v;
else if (v instanceof Installation) {
if (!v.active) throw trap("inactive-installation", "Installation is no longer active", site);
effect = v.def.effect;
target = v;
} else throw trap("type-mismatch", `Cannot select .${name} from ${show(v)}`, site);
const op = opNamed(effect, name);
if (op < 0) throw trap("unknown-operation", `${effect.name} has no operation ${name}`, site);
if (build && target !== null)
throw trap("type-mismatch", "A request constructor requires an interface type", site);
if (effect.ops[op].n === 0 && !build) return ask(d, effect, op, target, [], site, true);
return new OpRef(effect, op, target, build);
}
const $select = (d, v, name, site) =>
isHandler(v) ? $member(d, v, name, false, site) : $field(v, name, site);
const $perform = (d, effect, op, args, site, capture) =>
ask(d, effect, op, null, args, site, capture);
function ask(d, effect, op, target, args, site, capture) {
let inst = null;
let p = M.prompt;
if (d < $D && M.trace === null) {
inst = target;
if (inst === null && !effect.hostOnly) inst = linkInstallation(resolveLink(effect.name));
if (inst !== null) {
if (inst.active && inst.calls === null && inst.def.effect === effect && inst.def.direct[op]) {
while (p !== null && p.inst !== inst) p = p.below;
if (p === null && !inst.def.canonical) inst = null;
} else inst = null;
}
}
if (inst !== null) {
const { ctx, prompt, frames } = M;
const { def } = inst;
M.ctx = inst.outer;
if (p !== null) M.prompt = p.below;
let r;
try {
r = def.clauses[op](d + 3, inst, ...args, { inst, op, site });
if (def.machine && r !== $S) {
const t = transition(inst, op, r);
inst.state = t[0];
r = t[1];
}
} catch (e) {
M.ctx = ctx;
M.prompt = prompt;
frames.push(new Answering(inst, p, op, args, site, capture));
throw e;
}
M.ctx = ctx;
M.prompt = prompt;
if (r === $S) return later(new Answering(inst, p, op, args, site, capture));
if (capture || typeof r !== "object" || !$isErr(r)) return r;
M.sig = SIG_RAISE;
M.val = r;
return $S;
}
return wait(() => dispatch(effect, op, target, args, site, capture, null));
}
function describe(effect, op, args) {
return `<op ${effect.name}.${effect.ops[op].name}(${args.map(show).join(", ")})>`;
}
const describeDef = (def) => (def.machine ? theMachine(def.name) : theImpl(def.name));
function dispatch(effect, op, target, args, site, capture, slot) {
let inst = target;
if (inst === null && !effect.hostOnly) {
const l = resolveLink(slot ?? effect.name);
inst = linkInstallation(l);
if (inst === null && l?.cell instanceof Effect) {
op = opNamed(l.cell, effect.ops[op].name);
effect = l.cell;
}
}
if (inst === null) {
if (M.trace !== null) M.trace.asked = traceOp(effect, op, args, null, false);
M.pending = { effect, op, args, capture };
M.mode = STOPPED;
return;
}
const { def } = inst;
if (def.effect !== effect && def.effect.name !== effect.name) {
const own = opNamed(def.effect, effect.ops[op].name);
if (own >= 0) {
effect = def.effect;
op = own;
}
}
if (!inst.active) {
if (inst.calls !== null)
throw trap(
"inactive-installation",
`The actor serving ${effect.name} has stopped; its capability cannot be used outside the actor's callback`,
site,
);
throw trap("inactive-installation", `Installation of ${def.name} is no longer active`, site);
}
let p = M.prompt;
while (p !== null && p.inst !== inst) p = p.below;
if (p === null && !def.canonical && (M.sched === null || inOwnClause(inst))) {
throw trap(
"self-request",
`Defect: ${describeDef(def)} received ${describe(effect, op, args)} from inside its own clause`,
site,
);
}
const f = openClause(inst, p, op, args, site, capture);
settle(def.clauses[op](0, inst, ...args, f), false, false);
}
function inOwnClause(inst) {
for (let f = M.k; f !== null; f = f.b) if (f.kind === CLAUSE && f.inst === inst) return true;
return false;
}
function openClause(inst, prompt, op, args, site, capture) {
const ctx = prompt === null ? null : prompt.ctx;
const outer = prompt === null ? false : prompt.capture;
const k = captureKont(prompt, capture);
M.ctx = inst.outer;
const f = {
kind: CLAUSE,
inst,
op,
explicit: false,
k,
ctx,
capture: outer,
site,
span: 0,
around: 0,
};
push(f);
if (M.trace !== null) traceClause(f, prompt, args);
return f;
}
function $noClause(f, args) {
const { inst, op, site } = f;
const { def } = inst;
if (def.machine)
return trap(
"no-clause",
`${theMachine(def.name)} has no transition for ${describe(def.effect, op, args)} in state ${show(inst.state)}`,
site,
);
return trap(
"no-clause",
`No clause of ${theImpl(def.name)} matched ${describe(def.effect, op, args)}`,
site,
);
}
function transition(inst, op, v) {
const { def } = inst;
const o = def.effect.ops[op];
if (o.unit) {
if (!isState(def, v))
throw trap(
"type-mismatch",
`${def.name}: the ${o.name} clause must return the next state, got ${show(v)}`,
-1,
);
return [v, $wrap(o.wrap, $U)];
}
if (v instanceof $T2 && isState(def, v._0)) return [v._0, v._1];
throw trap(
"type-mismatch",
`${def.name}: the ${o.name} clause must return (next state, reply), got ${show(v)}`,
-1,
);
}
const W_OK = 1;
const W_SOME = 2;
const W_OK_SOME = 3;
const W_DISCARD = 4;
function $wrap(wrap, v) {
switch (wrap) {
case W_OK:
return $Ok(v);
case W_SOME:
return $Some(v);
case W_OK_SOME:
return $Ok($Some(v));
case W_DISCARD:
return $U;
}
return v;
}
function $reply(wrap, v, site) {
if (!(v instanceof $T2))
throw trap(
"type-mismatch",
`A transition must return (next state, reply), got ${show(v)}`,
site,
);
return new $T2(v._0, $wrap(wrap, v._1));
}
function captureKont(prompt, capture) {
const k = {
top: null,
prompt: null,
bottom: null,
depth: 0,
ctx: M.ctx,
capture,
task: M.sched === null ? null : M.sched.current,
span: M.trace === null ? 0 : M.trace.span,
};
if (prompt === null) return k;
k.top = M.k;
k.prompt = M.prompt;
k.bottom = prompt;
k.depth = M.depth - prompt.depth;
M.k = prompt.b;
M.prompt = prompt.below;
M.depth = prompt.depth;
M.ctx = null;
return k;
}
function reinstate(k) {
const { bottom } = k;
if (bottom !== null) {
const moved = M.depth - bottom.depth;
for (let p = k.prompt; p !== bottom; p = p.below) p.depth += moved;
bottom.depth = M.depth;
bottom.below = M.prompt;
bottom.b = M.k;
M.k = k.top;
M.prompt = k.prompt;
M.depth += k.depth;
k.top = null;
k.prompt = null;
k.bottom = null;
}
M.ctx = k.ctx;
if (M.trace !== null) M.trace.span = k.span;
return k.capture;
}
const stillHeld = (f) => (!f.explicit ? f.k : f.k.state === LIVE ? f.k.k : null);
function* framesOf(k0) {
const work = [k0];
while (work.length > 0) {
const k = work.pop();
for (let f = k.top; f !== null; f = f.b) {
yield f;
if (f.kind === CLAUSE && stillHeld(f) !== null) work.push(stillHeld(f));
if (f === k.bottom) break;
}
}
}
function needsCleanup(k) {
for (const f of framesOf(k))
if (
f.kind === BRACKET ||
f.kind === RELEASE ||
f.kind === TASK_SCOPE ||
f.kind === ACTOR ||
(f.kind === ACQUIRE && M.cancel_requested)
)
return true;
return false;
}
function dropKont(k) {
for (const f of framesOf(k)) if (f.kind === OWNER) f.inst.active = false;
}
const within = (top, wanted) => findFrame(top, wanted) !== null;
function findFrame(top, wanted) {
for (let f = top; f !== null; f = f.b) {
if (f.kind === wanted) return f;
if (f.kind === CLAUSE && stillHeld(f) !== null) {
for (const g of framesOf(stillHeld(f))) if (g.kind === wanted) return g;
}
}
return null;
}
const masks = (top) => within(top, RELEASE) || within(top, ACQUIRE);
function discard(k, next) {
push({ kind: UNWOUND, next });
reinstate(k);
transfer(TR_DISCARD, $U, 0);
}
function letGo(k, next) {
if (k === null) return false;
if (needsCleanup(k)) {
discard(k, next);
return true;
}
if (M.trace !== null) traceDropped(k);
dropKont(k);
return false;
}
function takeKont(r) {
if (r.state !== LIVE) return null;
const { k } = r;
r.state = DISCARDED;
r.k = null;
return k;
}
function dropTop() {
const f = M.k;
if (f.kind === OWNER) f.inst.active = false;
else if (f.kind === PROMPT) M.prompt = f.below;
else if (f.kind === CLAUSE && stillHeld(f) !== null) dropKont(stillHeld(f));
pop();
}
function resumeHandler(f) {
const v = M.val;
switch (f.kind) {
case SETUP:
return installed(f, v);
case REBIND:
M.ctx = f.ctx;
pop();
return;
case OWNER:
return dropTop();
case PROMPT: {
M.ctx = f.ctx;
dropTop();
const { def, env } = f.inst;
if (def.done === null) return giveChecked(v, f.capture);
push({ kind: COMPLETION, capture: f.capture });
return settle(def.done(0, env, v), false, false);
}
case COMPLETION:
pop();
return giveChecked(v, f.capture);
case CLAUSE: {
const span = M.trace === null ? 0 : clauseSpan(f);
pop();
if (!f.explicit) {
let answer = v;
if (f.inst.def.machine) {
const t = transition(f.inst, f.op, v);
f.inst.state = t[0];
answer = t[1];
}
const c = reinstate(f.k);
if (M.trace !== null) traceAnswer(span, answer);
return giveChecked(answer, c);
}
const left = takeKont(f.k);
if (M.trace !== null) {
traceEnd(span, "abandoned");
M.trace.span = f.around;
}
M.ctx = f.ctx;
return giveChecked(v, f.capture);
}
}
}
function leavePrompt(f) {
M.ctx = f.ctx;
if (M.trace !== null) M.trace.span = f.span;
}
function abandonHandler(f) {
if (f.kind === REBIND) M.ctx = f.ctx;
else if (f.kind === PROMPT) leavePrompt(f);
else if (f.kind === CLAUSE) {
if (M.trace !== null) traceAbandon(f);
const k = f.explicit ? takeKont(f.k) : f.k;
const ctx = f.explicit ? f.ctx : k.bottom !== null ? k.bottom.ctx : k.ctx;
pop();
if (letGo(k, going())) return true;
M.ctx = ctx;
return false;
}
dropTop();
return false;
}
function unwindHandler(f) {
const error = M.val;
const to = M.t_to;
if (f.kind === REBIND) M.ctx = f.ctx;
else if (f.kind === PROMPT) leavePrompt(f);
else if (f.kind === CLAUSE) {
if (M.trace !== null) {
if (to === null) traceRaise(f, error);
else tracePassed(f);
}
pop();
if (f.explicit || to !== null) {
const left = f.explicit ? takeKont(f.k) : f.k;
if (letGo(left, { kind: NX_FAIL, a: error, b: to })) return true;
if (f.explicit) M.ctx = f.ctx;
return false;
}
const { def } = f.inst;
const o = def.effect.ops[f.op];
if (!o.fallible) {
if (M.trace !== null) traceDropped(f.k);
dropKont(f.k);
const prefix = def.machine ? `${def.name}: the` : "The";
throw trap(
"undeclared-error",
`${prefix} ${o.name} clause failed with ${show(error)}, but ${o.name} declares no error`,
f.site,
);
}
giveChecked($Err(error), reinstate(f.k));
return true;
}
dropTop();
return false;
}
const TS_PARKED = 2;
const pending = (d) => d.task.state === TS_PARKED && d.task.decision === d;
const open = (t, d) =>
d === t.me ? t.own === null : pending(d) && !t.settled.some((s) => s[0] === d);
const betweenTurns = () => M.sched !== null && M.sched.current === null;
function answer(v) {
if (M.trace !== null) traceAsked(v);
const { capture } = M.pending;
M.pending = null;
giveChecked(v, capture);
}
const TO_OK = "ok";
const TO_ERROR = "error";
const TO_DEFECT = "defect";
const TO_CANCELLED = "cancelled";
const TO_ABANDONED = "abandoned";
class Trace {
constructor(values, skip) {
this.values = values;
this.skip = new Set(skip);
this.span = 0;
this.asked = 0;
this.serving = false;
this.caller = 0;
this.numbered = 0;
this.events = [];
}
}
const runningPath = () =>
M.sched !== null && M.sched.current !== null ? M.sched.current.path : "0";
function traceOp(effect, op, args, def, actor) {
const t = M.trace;
const span = ++t.numbered;
if (t.skip.has(effect.name)) return 0;
const by = def === null ? "host" : actor ? `actor ${written(def.name)}` : describeDef(def);
t.events.push({
start: span,
parent: t.span,
task: runningPath(),
effect: effect.name,
op: effect.ops[op].name,
by,
...(t.values ? { args } : {}),
});
return span;
}
function traceEnd(span, outcome, error, value) {
if (span === 0) return;
M.trace.events.push({
end: span,
outcome,
...(error === undefined || error === "" ? {} : { error }),
...(M.trace.values && value !== undefined ? { value } : {}),
});
}
const errorName = (v) => ($isErr(v) ? v.k.tag : "");
function traceAnswer(span, v) {
if (isVariantOf(v, $ERR)) traceEnd(span, TO_ERROR, errorName(v._0), v._0);
else traceEnd(span, TO_OK, "", v);
}
function traceLeft(span) {
if (M.t_kind === TR_CANCEL) traceEnd(span, TO_CANCELLED);
else if (M.t_kind === TR_DEFECT) traceEnd(span, TO_DEFECT, M.defects[M.t_id].code);
else traceEnd(span, TO_ABANDONED);
}
function traceAsked(v) {
const span = M.trace.asked;
M.trace.asked = 0;
traceAnswer(span, v);
}
function traceUnasked(outcome, error) {
const span = M.trace.asked;
M.trace.asked = 0;
traceEnd(span, outcome, error);
}
function traceClause(f, prompt, args) {
const t = M.trace;
f.around = prompt !== null ? prompt.span : t.span;
if (t.serving) {
f.span = 0;
t.serving = false;
if (t.caller !== 0) t.span = t.caller;
return;
}
const { def } = f.inst;
f.span = traceOp(def.effect, f.op, args, def, false);
if (f.span !== 0) t.span = f.span;
}
const clauseSpan = (f) => (f.explicit && f.k.state === RESUMED ? 0 : f.span);
function traceAbandon(f) {
traceLeft(clauseSpan(f));
M.trace.span = f.around;
}
function traceRaise(f, error) {
traceEnd(clauseSpan(f), TO_ERROR, errorName(error), error);
M.trace.span = f.around;
}
function tracePassed(f) {
traceEnd(clauseSpan(f), TO_ABANDONED);
M.trace.span = f.around;
}
function traceDropped(k) {
for (const f of framesOf(k)) if (f.kind === CLAUSE) traceEnd(clauseSpan(f), TO_ABANDONED);
}
class Tuple {
constructor(items) {
this.items = Object.freeze([...items]);
Object.freeze(this);
}
}
class Variant {
constructor(family, tag, fields = []) {
this.family = family;
this.tag = tag;
this.fields = Object.freeze([...fields]);
Object.freeze(this);
}
}
class RecordValue {
constructor(fields) {
this.fields = Object.freeze(
Object.assign(
Object.create(null),
Symbol.iterator in fields ? Object.fromEntries(fields) : fields,
),
);
Object.freeze(this);
}
}
class RangeValue {
constructor(first, last) {
this.first = first;
this.last = last;
Object.freeze(this);
}
}
class Opaque {
constructor(text) {
this.text = text;
Object.freeze(this);
}
toString() {
return this.text;
}
}
const display = (root) => textOf(root, displayPart);
function displayPart(v, put) {
if (v === H.UNIT) return "()";
if (typeof v === "string") return quote(v);
if (typeof v === "number") return showFloat(v);
if (Array.isArray(v)) return put("[", v, "]");
if (v instanceof H.Tuple) return put("(", v.items, ")");
if (v instanceof H.RangeValue) return `${v.first}..${v.last}`;
if (v instanceof H.Opaque) return v.text;
if (v instanceof H.RecordValue) {
const names = Object.keys(v.fields);
return names.length > 0 ? put("{ ", Object.values(v.fields), " }", names) : "{}";
}
if (v instanceof H.Variant)
return v.fields.length > 0 ? put(`${sourceName(v.tag)}(`, v.fields, ")") : sourceName(v.tag);
return String(v);
}
let H = {
UNIT: Object.freeze({ toString: () => "()" }),
Tuple,
Variant,
RecordValue,
RangeValue,
Opaque,
};
class Refused {
constructor(message) {
this.message = message;
}
}
class TelosFailure extends Error {
constructor(f) {
super(f.message);
this.name = "TelosFailure";
this.kind = f.kind;
this.code = f.code;
this.failure = f;
}
}
function failure(phase, code, message, site) {
const limitation = code === "unsupported";
const reason = phase === "host" ? "host" : limitation ? "unsupported" : "failed";
const place = P !== null && site >= 0 ? P.sites(site) : {};
const diagnostic = { phase, severity: "error", code, message, ...place };
const loc =
place.line === undefined
? {}
: { loc: { line: place.line, col: place.col }, origin: place.origin };
return new TelosFailure({
kind: phase,
reason,
limitation,
code,
message,
...loc,
diagnostics: [diagnostic],
});
}
let P = null;
function $sites(all, files) {
if (files === undefined)
return (i) =>
all[2 * i] === undefined ? {} : { span: { start: all[2 * i], end: all[2 * i + 1] } };
return (i) => {
const [file, start, end, line, col] = all.slice(5 * i, 5 * i + 5);
return file === undefined ? {} : { origin: files[file], span: { start, end }, line, col };
};
}
const refuse = (message) => failure("host", "host-call", message, -1);
const failed = (d) => failure(d.phase, d.code, d.message, d.site);
const MAX_EXPANSION = 64;
const ctorNames = { Ok: 1, Err: 1, Some: 1, None: 0 };
function ctorOf(family, tag, n) {
let kind = F_NAMED;
let arity;
if (family === "Result" || family === "Option") {
kind = family === "Result" ? F_RESULT : F_OPTION;
if ((family === "Result") === (tag === "Ok" || tag === "Err") && Object.hasOwn(ctorNames, tag))
arity = ctorNames[tag];
} else if (family === "error") {
kind = F_ERROR;
if (!Object.hasOwn(P.errors, tag)) throw new Refused(`No error named ${tag}`);
arity = P.errors[tag].length;
} else {
const alts = Object.hasOwn(P.types, family) ? P.types[family].union : undefined;
if (alts === undefined) throw new Refused(`No union named ${family} takes host values`);
arity = alts.find((a) => Array.isArray(a) && a[0] === tag)?.[1].length;
}
if (arity === undefined) throw new Refused(`No constructor ${tag} in ${family}`);
if (arity !== n) throw new Refused(`${tag} takes ${arity} field(s), got ${n}`);
return $ctor(kind, kind === F_ERROR ? "error" : family, tag, n);
}
function inward(value) {
const root = [];
const work = [];
const convert = (v, into, at) => {
switch (typeof v) {
case "bigint":
into[at] = $int(v);
return;
case "string":
if (v.isWellFormed !== undefined && !v.isWellFormed())
throw failure("host", "malformed-request", "A string holds half a surrogate pair", -1);
into[at] = v;
return;
case "boolean":
into[at] = v;
return;
case "number":
if (!Number.isFinite(v)) throw new Refused(`A Float must be finite, got ${showFloat(v)}`);
into[at] = new $Float(v);
return;
}
if (v === H.UNIT) into[at] = $U;
else if (v instanceof H.RangeValue) into[at] = new $Range($int(v.first), $int(v.last));
else if (v instanceof H.Opaque)
throw new Refused(`An opaque value cannot be passed to a Telos program: ${v.text}`);
else {
let items;
let make;
if (Array.isArray(v)) {
items = v;
make = (parts) => new $List(parts, 0);
} else if (v instanceof H.Tuple) {
items = v.items;
make = tupleOf;
} else if (v instanceof H.Variant) {
items = v.fields;
const c = ctorOf(v.family, v.tag, items.length);
make = (parts) => {
if (c === $ERR && !$isErr(parts[0]))
throw new Refused(`Err carries a declared error, got ${show(parts[0])}`);
return variant(c, parts);
};
} else if (v instanceof H.RecordValue) {
const names = Object.keys(v.fields);
items = names.map((x) => v.fields[x]);
make = (parts) => recordOf(parts.map((x, i) => [names[i], x]));
} else
throw new Refused(
`Telos has no type for ${v === null || v === undefined ? v : `a JS ${typeof v}`}`,
);
const parts = [];
work.push(() => {
into[at] = make(parts);
});
for (let i = items.length - 1; i >= 0; i--) work.push(() => convert(items[i], parts, i));
}
};
convert(value, root, 0);
while (work.length > 0) work.pop()();
return root[0];
}
const isOpaque = (v) =>
v instanceof $V
? v.k.tag.startsWith("#")
: !(
v === $U ||
v instanceof $Tuple ||
v instanceof $List ||
v instanceof $Rec ||
v instanceof $Range ||
v instanceof $Float
);
function outward(value) {
const root = [];
const work = [];
const convert = (v, into, at) => {
if (typeof v !== "object") into[at] = typeof v === "number" ? BigInt(v) : v;
else if (v === $U) into[at] = H.UNIT;
else if (isOpaque(v)) into[at] = new H.Opaque(show(v));
else if (v instanceof $Float) into[at] = v.v;
else if (v instanceof $Range) into[at] = new H.RangeValue(BigInt(v._0), BigInt(v._1));
else {
let items;
let make;
if (v instanceof $List) {
items = v.a;
make = Object.freeze;
} else if (v instanceof $Rec) {
items = v.names.map((x) => v["$" + x]);
make = (parts) => new H.RecordValue(parts.map((x, i) => [v.names[i], x]));
} else {
items = Array.from({ length: v instanceof $V ? v.k.n : v.size }, (_, i) => v["_" + i]);
make = (parts) =>
v instanceof $V ? new H.Variant(v.k.family, v.k.tag, parts) : new H.Tuple(parts);
}
const parts = [];
work.push(() => {
into[at] = make(parts);
});
for (let i = items.length - 1; i >= 0; i--) work.push(() => convert(items[i], parts, i));
}
};
convert(value, root, 0);
while (work.length > 0) work.pop()();
return root[0];
}
function showType(ty) {
if (ty === null) return "()";
if (typeof ty === "string") return ty;
if (Array.isArray(ty)) return `${ty[0]}<${ty.slice(1).map(showType).join(", ")}>`;
if (ty.tuple !== undefined) return `(${ty.tuple.map(showType).join(", ")})`;
if (ty.union !== undefined) return ty.union.map(showType).join(" | ");
if (ty.record !== undefined) {
const parts = ty.record.map(([name, t]) => `${name}: ${showType(t)}`);
if (ty.open !== undefined) parts.push(`..${ty.open}`);
return `{ ${parts.join(", ")} }`;
}
return ty.text;
}
function substitute(ty, params, args) {
if (ty === null || params.length === 0) return ty;
if (typeof ty === "string") {
const i = params.lastIndexOf(ty);
return i < 0 ? ty : i < args.length ? args[i] : { text: "_" };
}
const all = (ts) => ts.map((t) => substitute(t, params, args));
if (Array.isArray(ty)) return [ty[0], ...all(ty.slice(1))];
if (ty.tuple !== undefined) return { tuple: all(ty.tuple) };
if (ty.union !== undefined) return { union: all(ty.union) };
if (ty.record !== undefined)
return { ...ty, record: ty.record.map(([name, t]) => [name, substitute(t, params, args)]) };
return ty;
}
const SCALAR = {
Int: $isInt,
BigInt: $isInt,
Float: (v) => v instanceof $Float,
Bool: (v) => typeof v === "boolean",
String: (v) => typeof v === "string",
Unit: (v) => v === $U,
};
function conforms(type, value, what, deep) {
const work = [{ ty: type, error: false, v: value, depth: 0 }];
const expected = (text, v) => new Refused(`Expected ${text} for ${what}, got ${show(v)}`);
const check = (ty, v, depth = 0) =>
work.push({ ty: ty === undefined ? null : ty, error: false, v, depth });
while (work.length > 0) {
const { ty, error, v, depth } = work.pop();
if (error) {
conformsError(ty, v, expected, check);
continue;
}
if (ty === null) {
if (v !== $U) throw expected("Unit", v);
continue;
}
const named = typeof ty === "string" || Array.isArray(ty);
if (!named) {
if (ty.tuple !== undefined) {
if (!(v instanceof $Tuple) || v.size !== ty.tuple.length)
throw expected(`a ${ty.tuple.length}-tuple`, v);
ty.tuple.forEach((t, i) => check(t, v["_" + i]));
} else if (ty.record !== undefined) {
if (!(v instanceof $Rec)) throw expected("a record", v);
for (const [name, t] of ty.record) {
if (!v.names.includes(name))
throw new Refused(`Expected field ${name} in ${what}, got ${show(v)}`);
check(t, v["$" + name]);
}
if (ty.open === undefined) {
const extra = v.names.find((x) => !ty.record.some((f) => f[0] === x));
if (extra !== undefined)
throw new Refused(`Unexpected field ${extra} in ${what}, got ${show(v)}`);
}
} else if (ty.text !== "_") throw expected(ty.text, v);
continue;
}
const name = typeof ty === "string" ? ty : ty[0];
const args = typeof ty === "string" ? [] : ty.slice(1);
if (deep && Object.hasOwn(FIXED, name)) {
const w = FIXED[name];
if (!$isInt(v) || !holds(w, v)) throw expected(`${name} (${lowest(w)} to ${highest(w)})`, v);
} else if (Object.hasOwn(SCALAR, name)) {
if (!SCALAR[name](v)) throw expected(name, v);
} else if (name === "Range" && deep) {
if (!(v instanceof $Range)) throw expected(name, v);
} else if (name === "List" && args.length === 1) {
if (!(v instanceof $List)) throw expected("a List", v);
for (const x of v.a) check(args[0], x);
} else if (deep) {
if (name === "Never") throw new Refused(`No value has type Never (${what})`);
const mismatch = () => {
const of =
!(v instanceof $V) || v.k.kind < F_ERROR
? ""
: v.k.kind === F_ERROR
? " (an error)"
: ` of ${v.k.family}`;
return new Refused(`Expected ${showType(ty)} for ${what}, got ${show(v)}${of}`);
};
if (name === "Option" || name === "Result") {
if (!conformsBuiltin(name, args, v, work, check)) throw mismatch();
continue;
}
if (!Object.hasOwn(P.types, name)) throw expected(showType(ty), v);
if (depth > MAX_EXPANSION)
throw new Refused(`${showType(ty)} expands too deeply to check ${what}`);
const d = P.types[name];
if (d.union === undefined) check(substitute(d.alias, d.params, args), v, depth + 1);
else if (!conformsUnion(name, args, v, what, check)) throw mismatch();
}
}
}
function conformsBuiltin(name, args, v, work, check) {
if (name === "Option") {
if (v === $NONE) return true;
if (!isVariantOf(v, $SOME)) return false;
check(args[0], v._0);
return true;
}
if (!isResult(v)) return false;
if (v.k === $ERR)
work.push({ ty: args[1] === undefined ? null : args[1], error: true, v: v._0, depth: 0 });
else check(args[0], v._0);
return true;
}
function conformsUnion(decl, given, v, what, check) {
if (!(v instanceof $V)) return false;
const todo = [{ name: decl, args: given, depth: 0 }];
while (todo.length > 0) {
const { name, args, depth } = todo.pop();
if (depth > MAX_EXPANSION) return false;
const d = P.types[name];
for (const alt of d.union) {
if (Array.isArray(alt)) {
const [tag, fields] = alt;
if (v.k.kind === F_NAMED && v.k.family === name && v.k.tag === tag) {
if (fields.length !== v.k.n)
throw new Refused(`${tag} takes ${fields.length} field(s), got ${v.k.n} (${what})`);
fields.forEach((t, i) => check(substitute(t, d.params, args), v["_" + i]));
return true;
}
} else {
const [name, ...more] = [substitute(alt.spread, d.params, args)].flat();
todo.push({ name, args: more, depth: depth + 1 });
}
}
}
return false;
}
function conformsError(set, v, expected, check) {
if (!$isErr(v)) throw expected(`an error of ${set === null ? "Never" : showType(set)}`, v);
let any = false;
const names = [];
const todo = set === null ? [] : [set];
while (todo.length > 0) {
const x = todo.pop();
if (x !== null && x.union !== undefined) todo.push(...x.union.slice().reverse());
else if (typeof x !== "string") any = true;
else if (x === "Never") continue;
else if (Object.hasOwn(P.errors, x)) names.push(x);
else if (Object.hasOwn(P.sets, x)) names.push(...P.sets[x]);
else any = true;
}
if (!any && !names.includes(v.k.tag))
throw expected(`an error of ${names.length === 0 ? "Never" : names.join(" | ")}`, v);
if (Object.hasOwn(P.errors, v.k.tag))
P.errors[v.k.tag].forEach((t, i) => i < v.k.n && check(t, v["_" + i]));
}
function admitted(f) {
try {
return f();
} catch (e) {
throw e instanceof Refused ? refuse(e.message) : e;
}
}
function entryNamed(name) {
if (typeof name !== "string" || !Object.hasOwn(P.entries, name))
throw refuse(`No function named ${name}`);
return P.entries[name];
}
function begin(name, args, limits, trace) {
const e = entryNamed(name);
if (limits.maxScopes)
throw refuse("A compiled program has no limit on scopes: JavaScript's heap can't be counted");
if (args.length !== e.params.length)
throw refuse(`${name} expects ${e.params.length} argument(s), got ${args.length}`);
const run = new Run(limits);
const values = admitted(() =>
args.map((a, i) => {
const v = inward(a);
const [param, ty] = e.params[i];
if (ty !== undefined) conforms(ty, v, `argument ${param} of ${name}`, true);
return v;
}),
);
if (e.f.n !== values.length)
throw refuse(`${name} expects ${e.f.n} argument(s), got ${values.length}`);
if (trace !== undefined) run.trace = new Trace(trace.values ?? false, trace.skip ?? []);
run.mode = RUN;
run.entry = () => call(e.f, values, -1, true);
return run;
}
function inRun(run, f) {
const outer = M;
const depth = $D;
const fuel = $F;
const most = $most;
M = run;
$most = run.max_items;
$D = Math.min(DEEP, run.max_frames);
try {
return f();
} finally {
M = outer;
$D = depth;
$F = fuel;
$most = most;
}
}
class Live {
constructor(id, run, granted, instances) {
this.id = id;
this.run = run;
this.granted = granted;
this.instances = instances;
this.waiting = [];
this.issued = 0;
this.withdrawn = [];
this.retired = new Set();
this.cancelled = new Set();
this.dropped = [];
this.causes = null;
this.events = [];
this.ended = false;
}
step(budget) {
if (this.ended) throw refuse("This execution has already finished");
try {
return inRun(this.run, () => this.advance(budget));
} catch (e) {
if (e instanceof TelosFailure) throw e;
this.finish();
const found = failure("runtime", "internal", `The run stopped: ${e}`, -1);
found.cause = e;
throw found;
}
}
advance(budget) {
if (this.syncEvents()) return { status: "paused" };
if (budget !== undefined) {
if (!P.metered)
throw refuse(
"This program was compiled without step budgets; compile it with --metered to bound a step",
);
if (budget <= 0 && (M.mode !== STOPPED || betweenTurns())) return { status: "paused" };
}
$F = budget ?? Infinity;
for (;;) {
const out = drive();
this.syncEvents();
const over = out === DONE || out === CANCELLED || out === FAILED;
const refused = this.sync(over);
if (refused !== null) {
if (!over) continue;
if (out !== FAILED) {
this.finish();
throw refused;
}
}
switch (out) {
case PAUSED:
return { status: "paused" };
case DONE: {
const value = outward(M.val);
this.finish();
return { status: "done", value };
}
case CANCELLED:
this.finish();
return { status: "cancelled" };
case FAILED: {
const e = failed(M.defect);
this.finish();
throw e;
}
}
if (this.waiting.length === 0) throw refuse("Internal error: lost a pending request");
return { status: "suspended", ...this.shown(this.waiting[0]) };
}
}
shown(w) {
const { effect, op, args } = w;
const request = { effect: effect.name, op: effect.ops[op].name, args: args.map(outward) };
return {
token: `${this.id}:${w.index}`,
task: w.task,
request,
...(w.span === 0 ? {} : { span: w.span }),
};
}
sync(over) {
let refused = null;
const { sched, pending, trace } = M;
let issued = [];
if (sched !== null) {
issued = sched.issued;
sched.issued = [];
} else if (pending !== null && this.waiting.length === 0) {
issued = [{ id: -1, task: "0", ...pending, span: trace === null ? 0 : trace.asked }];
}
for (const r of issued) {
const name = r.effect.name;
if (!this.granted.includes(name)) {
const d = new Trap(
"host",
"host-call",
`Unhandled operation ${name}.${r.effect.ops[r.op].name}: the host does not provide ${name}`,
-1,
);
if (!over) refuseRequest(r.id, d);
refused ??= failed(d);
if (r.id !== -1) this.issued++;
continue;
}
r.index = this.issued++;
this.waiting.push(r);
}
this.syncWithdrawn();
return refused;
}
syncWithdrawn() {
const { sched } = this.run;
if (sched === null) return;
for (const id of sched.withdrawn) {
const w = this.waiting.find((x) => x.id === id);
if (w === undefined) continue;
this.retired.add(w.index);
this.withdrawn.push(this.shown(w));
this.drop(w);
}
sched.withdrawn = [];
}
drop(w) {
this.waiting = this.waiting.filter((x) => x !== w);
}
syncEvents() {
const { trace } = this.run;
if (trace === null || trace.events.length === 0) return false;
for (const e of trace.events) {
if (e.args !== undefined) e.args = e.args.map(outward);
if (e.value !== undefined) e.value = outward(e.value);
this.events.push(e);
}
trace.events = [];
return true;
}
finish() {
this.ended = true;
this.dropped = this.waiting;
this.waiting = [];
this.causes = this.run.causes.map(outward);
this.run = { sched: null, trace: null };
}
pendingCauses() {
return this.causes ?? this.run.causes.map(outward);
}
news() {
const out = {};
if (this.withdrawn.length > 0) out.withdrawn = this.withdrawn;
if (this.events.length > 0) out.events = this.events;
this.withdrawn = [];
this.events = [];
return out;
}
index(token) {
const m = /^\+?(\d+):\+?(\d+)$/.exec(token);
if (m === null || Number(m[1]) > 0xffffffff || BigInt(m[2]) >> 64n !== 0n)
throw failure("host", "malformed-request", `Malformed token ${quote(token)}`, -1);
if (Number(m[1]) !== this.id) throw refuse("This token belongs to another execution");
return Number(m[2]);
}
find(token) {
const index = this.index(token);
const w = this.waiting.find((x) => x.index === index);
if (w !== undefined) return w;
if (index >= this.issued) throw refuse("This token was not issued by this execution");
if (this.dropped.some((x) => x.index === index))
throw refuse("This execution has already finished");
const how = this.cancelled.has(index)
? "cancelled"
: this.retired.has(index)
? "withdrawn by the runtime"
: "resumed";
throw refuse(`This suspension token was already ${how}; a token is one-shot`);
}
answerFor(w, answer) {
const op = w.effect.ops[w.op];
return admitted(() => {
const v = inward(answer);
const what = `answer to ${w.effect.name}.${op.name}`;
const deep = P.declared.includes(w.effect.name);
if (op.params === undefined) {
conforms(op.answer, v, what, deep);
return v;
}
const given = this.instances.filter((x) => x[0] === w.effect.name).map((x) => x.slice(1));
if (given.length === 0) given.push([]);
let refused;
for (const args of given) {
try {
conforms(substitute(op.answer, op.params, args), v, what, deep);
return v;
} catch (e) {
refused ??= e;
}
}
throw refused;
});
}
complete(token, answer) {
const w = this.find(token);
const v = this.answerFor(w, answer);
inRun(this.run, () => answerRequest(w.id, v));
this.drop(w);
this.syncWithdrawn();
this.syncEvents();
}
completeTogether(answers) {
for (const { token } of answers) this.index(token);
const all = answers.map(({ token, answer }) => {
const w = this.find(token);
return { token, w, v: this.answerFor(w, answer) };
});
if (new Set(all.map((x) => x.w)).size !== all.length)
throw refuse("A token appears twice in one delivery");
const { sched } = this.run;
const at = (w) => (sched === null ? undefined : sched.host.find((x) => x.id === w.id));
const decided = all.map((x) => at(x.w));
const delivered = [];
all.forEach(({ token, w, v }, i) => {
const own = decided[i];
if (
own !== undefined &&
decided.some((o) => o !== undefined && o.decision === own.decision && o.branch < own.branch)
)
return;
inRun(this.run, () => answerRequest(w.id, v));
this.drop(w);
delivered.push(token);
});
this.syncWithdrawn();
this.syncEvents();
return delivered;
}
cancel(token, failed = false) {
const w = this.find(token);
const unwinding = inRun(this.run, () => cancelRequest(w.id, failed));
this.syncEvents();
if (!unwinding) return "deferred";
this.drop(w);
this.cancelled.add(w.index);
return "unwinding";
}
abandon() {
if (this.ended) return false;
this.finish();
this.events = [];
return true;
}
}
function answerRequest(id, v) {
if (M.sched === null) return answer(v);
}
function cancelRequest(id, failed) {
if (M.sched === null) {
if (failed ? within(M.k, RELEASE) : masks(M.k)) {
M.cancel_requested = true;
return false;
}
if (M.trace !== null) traceUnasked(TO_CANCELLED);
M.pending = null;
transfer(TR_CANCEL, $U, 0);
return true;
}
return true;
}
function refuseRequest(id, d) {
M.defects.push(d);
if (M.trace !== null) traceUnasked(TO_DEFECT, d.code);
M.pending = null;
transfer(TR_DEFECT, $U, M.defects.length - 1);
}
class Program {
#live = new Map();
#last = 0;
get metered() {
return P.metered;
}
get effects() {
return P.effects;
}
get functions() {
return Object.keys(P.entries).sort(textOrder);
}
get artifact() {
return P.artifact;
}
use(classes) {
H = classes;
return this;
}
signature(name) {
const e = entryNamed(name);
return { params: e.params.map((x) => x[0]), requirements: e.needs };
}
call(name, ...args) {
if (entryNamed(name).needs.length > 0)
throw refuse(`${name} requires host capabilities; use start() or run() to execute it`);
const run = begin(name, args, {}, undefined);
const live = new Live(0, run, [], []);
const s = live.step();
if (s.status === "done") return s.value;
throw refuse(
s.status === "suspended"
? `The execution waits on ${s.request.effect}.${s.request.op}; resume or cancel it`
: "The execution was cancelled",
);
}
start(name, args = [], { capabilities = [], limits = {}, trace } = {}) {
const run = begin(name, args, limits, trace);
for (const c of capabilities)
if (!P.effects.includes(c))
throw refuse(`Capability ${c} is not an effect declared by the script`);
const missing = P.entries[name].needs.filter((x) => !capabilities.includes(x));
if (missing.length > 0)
throw refuse(`${name} requires ${missing.join(", ")}, which the host does not provide`);
const live = new Live(++this.#last, run, capabilities, P.entries[name].instances ?? []);
this.#live.set(live.id, live);
return live.id;
}
execution(id) {
const live = this.#live.get(id);
if (live === undefined)
throw failure(
"host",
"unknown-handle",
`No execution ${id}; it was disposed or never started`,
-1,
);
return live;
}
request(op, r) {
const live = () => this.execution(r.execution);
switch (op) {
case "signature":
return this.signature(r.entry);
case "call":
return { value: this.call(r.entry, ...r.args) };
case "start":
return { execution: this.start(r.entry, r.args, r) };
case "step": {
const x = live();
try {
const s = x.step(r.budget === undefined ? undefined : Number(r.budget));
return { ...s, ...x.news() };
} catch (e) {
if (e instanceof TelosFailure) Object.assign(e.failure, x.news());
throw e;
}
}
case "pending": {
const x = live();
return {
suspension:
x.waiting.length === 0 ? null : { status: "suspended", ...x.shown(x.waiting[0]) },
};
}
case "outstanding": {
const x = live();
return { requests: x.waiting.map((w) => x.shown(w)) };
}
case "complete": {
const x = live();
x.complete(r.token, r.answer);
return x.news();
}
case "complete_together": {
const x = live();
return { delivered: x.completeTogether(r.answers), ...x.news() };
}
case "cancel": {
const x = live();
return { cancel: x.cancel(r.token, r.failed === true), ...x.news() };
}
case "abandon":
return { abandoned: live().abandon() };
case "drop_program":
return { dropped: true };
case "drop_execution": {
const x = this.#live.get(r.execution);
this.#live.delete(r.execution);
return { dropped: x !== undefined, abandoned: x !== undefined && x.abandon() };
}
case "stats":
return { programs: 1, executions: this.#live.size, graphs: 0 };
}
throw failure("host", "malformed-request", `Unknown operation ${quote(op)}`, -1);
}
async run(name, args = [], handlers = {}) {
const id = this.start(name, args, { capabilities: Object.keys(handlers) });
const x = this.execution(id);
const asked = new Map();
let thrown = null;
let settled = [];
let wake = null;
const ask = ({ token, request: { effect, op, args: given } }) => {
asked.set(token, true);
const arrive = (s) => {
settled.push(s);
wake?.();
};
Promise.resolve()
.then(() => {
const table = handlers[effect];
const f = table?.[op];
if (typeof f !== "function" || f === Object.prototype[op])
throw refuse(`Host provides ${effect} but has no function for ${effect}.${op}`);
return f.apply(table, given);
})
.then(
(v) => arrive({ token, v }),
(error) => arrive({ token, error, failed: true }),
);
};
const stop = (failed) => {
for (const y of failed) {
if (x.cancel(y.token, true) === "deferred" && thrown !== null) throw thrown.error;
thrown ??= y;
}
};
const deliver = (answers) => {
const give = (some) => x.completeTogether(some.map((y) => ({ token: y.token, answer: y.v })));
try {
if (answers.length > 0) give(answers);
return [];
} catch (error) {
if (answers.length === 1) return [{ token: answers[0].token, error }];
return answers.flatMap((y) => deliver([y]));
}
};
try {
for (;;) {
const s = x.step();
if (s.status === "done") return s.value;
if (s.status === "cancelled")
throw thrown === null ? refuse("The run was cancelled") : thrown.error;
for (const w of x.news().withdrawn ?? []) asked.delete(w.token);
for (const w of x.waiting) if (!asked.has(`${id}:${w.index}`)) ask(x.shown(w));
if (settled.length === 0) await new Promise((resolve) => (wake = resolve));
wake = null;
const batch = settled.filter((y) => asked.delete(y.token));
settled = [];
stop(batch.filter((y) => y.failed));
stop(deliver(batch.filter((y) => !y.failed)));
}
} catch (error) {
throw thrown === null ? error : thrown.error;
} finally {
this.request("drop_execution", { execution: id });
}
}
}
{
const wait_for$53f = new $Fn(wait_for$53, 2, "wait_for", null, null, null, null);
const begin$54f = new $Fn(begin$54, 2, "begin", null, null, null, null);
const schedule$55f = new $Fn(schedule$55, 2, "schedule", null, null, null, null);
const keep_schedule$56f = new $Fn(keep_schedule$56, 2, "keep_schedule", null, null, null, null);
const time_came$57f = new $Fn(time_came$57, 3, "time_came", null, null, null, null);
const wait_for_quiet$58f = new $Fn(wait_for_quiet$58, 2, "wait_for_quiet", null, null, null, null);
const quiet_over$59f = new $Fn(quiet_over$59, 3, "quiet_over", null, null, null, null);
const pause$60f = new $Fn(pause$60, 2, "pause", null, null, null, null);
const restart_now$61f = new $Fn(restart_now$61, 2, "restart_now", null, null, null, null);
const cancelled$62f = new $Fn(cancelled$62, 1, "cancelled", null, null, null, null);
const join$63f = new $Fn(join$63, 2, "join", null, null, null, null);
const still_busy$64f = new $Fn(still_busy$64, 1, "still_busy", null, null, null, null);
const looked$65f = new $Fn(looked$65, 3, "looked", null, null, null, null);
const shown$66f = new $Fn(shown$66, 1, "shown", null, null, null, null);
const show$67f = new $Fn(show$67, 4, "show", null, null, null, null);
const span$68f = new $Fn(span$68, 1, "span", null, null, null, null);
const two$69f = new $Fn(two$69, 4, "two", null, null, null, null);
const restart$70f = new $Fn(restart$70, 2, "restart", null, null, null, null);
const C$10 = $ctor(3, "Phase", "ForTime", 2);
const C$3 = $ctor(1, "Option", "None", 0);
const C$11 = $ctor(3, "Phase", "ForQuiet", 1);
const C$12 = $ctor(3, "Phase", "ForPauses", 1);
const C$13 = $ctor(3, "Phase", "ForStops", 1);
const C$14 = $ctor(3, "Phase", "Over", 0);
const E$2 = $effect("Threads", [{ name: "Pause", n: 0, fallible: false, unit: true, wrap: 0, answer: "Unit" }, { name: "Stop", n: 0, fallible: false, unit: true, wrap: 0, answer: "Unit" }, { name: "Resume", n: 0, fallible: false, unit: true, wrap: 0, answer: "Unit" }], [], false);
const E$4 = $effect("Clock", [{ name: "Now", n: 0, fallible: false, unit: false, wrap: 0, answer: "Int" }, { name: "Date", n: 1, fallible: false, unit: false, wrap: 0, answer: "String" }], [], false);
const E$1 = $effect("Runs", [{ name: "Turns", n: 0, fallible: false, unit: false, wrap: 0, answer: ["List", "String"] }, { name: "Busy", n: 0, fallible: false, unit: false, wrap: 0, answer: ["List", "String"] }], [], false);
const E$0 = $effect("Helmd", [{ name: "Next", n: 1, fallible: false, unit: false, wrap: 0, answer: "Event" }, { name: "Show", n: 1, fallible: false, unit: true, wrap: 0, answer: "Unit" }, { name: "Announce", n: 0, fallible: false, unit: true, wrap: 0, answer: "Unit" }, { name: "Cancelled", n: 1, fallible: false, unit: true, wrap: 0, answer: "Unit" }, { name: "Restart", n: 1, fallible: false, unit: true, wrap: 0, answer: "Unit" }], [], false);
const E$5 = $effect("Log", [{ name: "Info", n: 1, fallible: false, unit: true, wrap: 0, answer: "Unit" }, { name: "Warn", n: 1, fallible: false, unit: true, wrap: 0, answer: "Unit" }], [], false);
const C$17 = $ctor(2, "error", "ItsOver", 0);
const E$6 = $effect("Pending", [{ name: "Ask", n: 1, fallible: false, unit: true, wrap: 0, answer: "Unit" }, { name: "Cancel", n: 0, fallible: false, unit: true, wrap: 0, answer: "Unit" }, { name: "Tick", n: 0, fallible: false, unit: true, wrap: 0, answer: "Unit" }, { name: "Wake", n: 0, fallible: true, unit: false, wrap: 1, answer: ["Result", "Int", "ItsOver"] }], [], false);
const D$0 = $def({ name: "machine Pending", effect: E$6, params: 2, setup: machine_Pending$0_setup, clauses: [machine_Pending$0_Ask$, machine_Pending$0_Cancel$, machine_Pending$0_Tick$, machine_Pending$0_Wake$], direct: [true, true, true, true], machine: true });
const C$4 = $ctor(3, "Event", "Ask", 1);
const C$5 = $ctor(3, "Event", "Cancel", 0);
const C$6 = $ctor(3, "Event", "Tick", 0);
class R$0 extends $Rec { constructor(a0, a1, a2, a3, a4, t) { super(); this.$asked = a0; this.$at = a1; this.$deadline = a2; this.$reason = a3; this.$step = a4; this.t = t; } }
$shaped(R$0, ["asked", "at", "deadline", "reason", "step"]);
const C$7 = $ctor(3, "Step", "Scheduled", 0);
const C$8 = $ctor(3, "Step", "Waiting", 0);
const C$9 = $ctor(3, "Step", "Pausing", 0);
const E$3 = $effect("Schedule", [{ name: "Save", n: 2, fallible: false, unit: true, wrap: 0, answer: "Unit" }, { name: "Clear", n: 0, fallible: false, unit: true, wrap: 0, answer: "Unit" }], [], false);
class R$1 extends $Rec { constructor(a0, a1, a2, a3, t) { super(); this.$asked = a0; this.$at = a1; this.$reason = a2; this.$waited = a3; this.t = t; } }
$shaped(R$1, ["asked", "at", "reason", "waited"]);
class R$2 extends $Rec { constructor(a0, a1, a2, a3, a4, a5, t) { super(); this.$deadline = a0; this.$look = a1; this.$plan = a2; this.$seen = a3; this.$since = a4; this.$until = a5; this.t = t; } }
$shaped(R$2, ["deadline", "look", "plan", "seen", "since", "until"]);
function machine_Pending$0_setup($d, $s, asked, limits) {
if ($d > $D) return $deep(2, machine_Pending$0_setupr, [asked, limits]);
let $1, $pc = 0;
$L: {
if (typeof asked === "object" && $isErr(asked)) return $fail(asked, null);
if (typeof limits === "object" && $isErr(limits)) return $fail(limits, null);
if (($1 = begin$54($d + 1, null, asked, limits)) === $S) { $pc = 1; break $L; }
return $ready([limits], $1);
}
return $keep(2, machine_Pending$0_setupr, $pc, [asked, limits, $1], null);
}
function machine_Pending$0_setupr($f, $v) {
const $x = $f.v;
let $pc = $f.pc, asked = $x[0], limits = $x[1], $1 = $x[2];
$L: {
if ($pc === 0) {
if (typeof asked === "object" && $isErr(asked)) return $fail(asked, null);
if (typeof limits === "object" && $isErr(limits)) return $fail(limits, null);
}
if (($1 = $pc === 0 ? begin$54(1, null, asked, limits) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
return $ready([limits], $1);
}
return $keep(2, machine_Pending$0_setupr, $pc, [asked, limits, $1], null);
}
function machine_Pending$0_Ask$($d, $s, a0, $c) {
if ($d > $D) return $deep(2, machine_Pending$0_Ask$r, [$s, a0, $c]);
let state, plan, at, asked, limits, joined, sooner, wait, asked_2, limits_2, joined_2, wait_2, asked_3, wait_3, asked_4, $1, $2, $3, $4, $5, $6, $pc = 0;
$L: {
state = $s.state;
if (state.k === C$10) {
plan = state._0;
at = state._1;
asked = a0;
limits = $s.env[0];
if (typeof plan === "object" && $isErr(plan)) return $fail(plan, null);
if (typeof asked === "object" && $isErr(asked)) return $fail(asked, null);
if (($1 = join$63($d + 1, null, plan, asked)) === $S) { $pc = 1; break $L; }
joined = $1;
$2 = (($1 = asked.$at) !== undefined ? $1 : $select(0, asked, "at", 0));
if ($2 === C$3.none) {
if (typeof at === "object" && $isErr(at)) return $fail(at, null);
if (typeof limits === "object" && $isErr(limits)) return $fail(limits, null);
return ($3 = time_came$57($d + 1, null, joined, at, limits)) === $S ? $tailBody() : $3;
}
if ($2.k === $SOME) {
sooner = $2._0;
if (typeof sooner === "number" && typeof at === "number") {
$3 = sooner < at;
} else {
if (typeof sooner === "object" && $isErr(sooner)) return $fail(sooner, null);
if (typeof at === "object" && $isErr(at)) return $fail(at, null);
$3 = $.lt(sooner, at, 1);
}
if ($3) {
return ($4 = schedule$55($d + 1, null, joined, sooner)) === $S ? $tailBody() : $4;
}
return ($4 = keep_schedule$56($d + 1, null, joined, at)) === $S ? $tailBody() : $4;
}
throw $noMatch($2, "match", 2);
}
if (state.k === C$11) {
wait = state._0;
asked_2 = a0;
limits_2 = $s.env[0];
if (typeof wait === "object" && $isErr(wait)) return $fail(wait, null);
$2 = (($1 = wait.$plan) !== undefined ? $1 : $select(0, wait, "plan", 3));
if (typeof asked_2 === "object" && $isErr(asked_2)) return $fail(asked_2, null);
if (($3 = join$63($d + 1, null, $2, asked_2)) === $S) { $pc = 2; break $L; }
joined_2 = $spread([[null, wait, 4], ["plan", $3]]);
$5 = ($2 = (($1 = asked_2.$when_quiet) !== undefined ? $1 : $select(0, asked_2, "when_quiet", 5)), $2 === true || $2 !== false && $notBool($2, "||", 6));
if (!$5) {
$4 = (($3 = asked_2.$at) !== undefined ? $3 : $select(0, asked_2, "at", 7));
if (typeof $4 === "object" && $isErr($4)) return $fail($4, null);
$5 = (typeof $4 !== "object" ? $4 !== C$3.none : $.ne($4, C$3.none, 8));
}
if ($5) {
return ($6 = shown$66($d + 1, null, new $V1(C$11, joined_2))) === $S ? $tailBody() : $6;
}
if (typeof limits_2 === "object" && $isErr(limits_2)) return $fail(limits_2, null);
return ($6 = quiet_over$59($d + 1, null, joined_2, " (cut short by a restart asked for now)", limits_2)) === $S ? $tailBody() : $6;
}
if (state.k === C$12) {
wait_2 = state._0;
asked_3 = a0;
if (typeof wait_2 === "object" && $isErr(wait_2)) return $fail(wait_2, null);
$2 = (($1 = wait_2.$plan) !== undefined ? $1 : $select(0, wait_2, "plan", 9));
if (typeof asked_3 === "object" && $isErr(asked_3)) return $fail(asked_3, null);
if (($3 = join$63($d + 1, null, $2, asked_3)) === $S) { $pc = 3; break $L; }
return ($4 = shown$66($d + 1, null, new $V1(C$12, $spread([[null, wait_2, 10], ["plan", $3]])))) === $S ? $tailBody() : $4;
}
if (state.k === C$13) {
wait_3 = state._0;
asked_4 = a0;
if (typeof wait_3 === "object" && $isErr(wait_3)) return $fail(wait_3, null);
$2 = (($1 = wait_3.$plan) !== undefined ? $1 : $select(0, wait_3, "plan", 11));
if (typeof asked_4 === "object" && $isErr(asked_4)) return $fail(asked_4, null);
if (($3 = join$63($d + 1, null, $2, asked_4)) === $S) { $pc = 4; break $L; }
return ($4 = shown$66($d + 1, null, new $V1(C$13, $spread([[null, wait_3, 12], ["plan", $3]])))) === $S ? $tailBody() : $4;
}
if (state === C$14.none) {
return C$14.none;
}
throw $noClause($c, [a0]);
}
return $keep(2, machine_Pending$0_Ask$r, $pc, [$s, a0, $c, state, plan, at, asked, limits, joined, sooner, wait, asked_2, limits_2, joined_2, wait_2, asked_3, wait_3, asked_4, $1, $2, $3, $4, $5, $6], null);
}
function machine_Pending$0_Ask$r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, $s = $x[0], a0 = $x[1], $c = $x[2], state = $x[3], plan = $x[4], at = $x[5], asked = $x[6], limits = $x[7], joined = $x[8], sooner = $x[9], wait = $x[10], asked_2 = $x[11], limits_2 = $x[12], joined_2 = $x[13], wait_2 = $x[14], asked_3 = $x[15], wait_3 = $x[16], asked_4 = $x[17], $1 = $x[18], $2 = $x[19], $3 = $x[20], $4 = $x[21], $5 = $x[22], $6 = $x[23];
$L: {
if ($pc === 0) {
state = $s.state;
}
if ($pc <= 1) {
if ($pc !== 0 || state.k === C$10) {
if ($pc === 0) {
plan = state._0;
at = state._1;
asked = a0;
limits = $s.env[0];
if (typeof plan === "object" && $isErr(plan)) return $fail(plan, null);
if (typeof asked === "object" && $isErr(asked)) return $fail(asked, null);
}
if (($1 = $pc === 0 ? join$63(1, null, plan, asked) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
joined = $1;
$2 = (($1 = asked.$at) !== undefined ? $1 : $select(0, asked, "at", 0));
if ($2 === C$3.none) {
if (typeof at === "object" && $isErr(at)) return $fail(at, null);
if (typeof limits === "object" && $isErr(limits)) return $fail(limits, null);
return ($3 = time_came$57(1, null, joined, at, limits)) === $S ? $tailBody() : $3;
}
if ($2.k === $SOME) {
sooner = $2._0;
if (typeof sooner === "number" && typeof at === "number") {
$3 = sooner < at;
} else {
if (typeof sooner === "object" && $isErr(sooner)) return $fail(sooner, null);
if (typeof at === "object" && $isErr(at)) return $fail(at, null);
$3 = $.lt(sooner, at, 1);
}
if ($3) {
return ($4 = schedule$55(1, null, joined, sooner)) === $S ? $tailBody() : $4;
}
return ($4 = keep_schedule$56(1, null, joined, at)) === $S ? $tailBody() : $4;
}
throw $noMatch($2, "match", 2);
}
}
if ($pc <= 2) {
if ($pc !== 0 || state.k === C$11) {
if ($pc === 0) {
wait = state._0;
asked_2 = a0;
limits_2 = $s.env[0];
if (typeof wait === "object" && $isErr(wait)) return $fail(wait, null);
$2 = (($1 = wait.$plan) !== undefined ? $1 : $select(0, wait, "plan", 3));
if (typeof asked_2 === "object" && $isErr(asked_2)) return $fail(asked_2, null);
}
if (($3 = $pc === 0 ? join$63(1, null, $2, asked_2) : ($pc = 0, $v)) === $S) { $pc = 2; break $L; }
joined_2 = $spread([[null, wait, 4], ["plan", $3]]);
$5 = ($2 = (($1 = asked_2.$when_quiet) !== undefined ? $1 : $select(0, asked_2, "when_quiet", 5)), $2 === true || $2 !== false && $notBool($2, "||", 6));
if (!$5) {
$4 = (($3 = asked_2.$at) !== undefined ? $3 : $select(0, asked_2, "at", 7));
if (typeof $4 === "object" && $isErr($4)) return $fail($4, null);
$5 = (typeof $4 !== "object" ? $4 !== C$3.none : $.ne($4, C$3.none, 8));
}
if ($5) {
return ($6 = shown$66(1, null, new $V1(C$11, joined_2))) === $S ? $tailBody() : $6;
}
if (typeof limits_2 === "object" && $isErr(limits_2)) return $fail(limits_2, null);
return ($6 = quiet_over$59(1, null, joined_2, " (cut short by a restart asked for now)", limits_2)) === $S ? $tailBody() : $6;
}
}
if ($pc <= 3) {
if ($pc !== 0 || state.k === C$12) {
if ($pc === 0) {
wait_2 = state._0;
asked_3 = a0;
if (typeof wait_2 === "object" && $isErr(wait_2)) return $fail(wait_2, null);
$2 = (($1 = wait_2.$plan) !== undefined ? $1 : $select(0, wait_2, "plan", 9));
if (typeof asked_3 === "object" && $isErr(asked_3)) return $fail(asked_3, null);
}
if (($3 = $pc === 0 ? join$63(1, null, $2, asked_3) : ($pc = 0, $v)) === $S) { $pc = 3; break $L; }
return ($4 = shown$66(1, null, new $V1(C$12, $spread([[null, wait_2, 10], ["plan", $3]])))) === $S ? $tailBody() : $4;
}
}
if ($pc !== 0 || state.k === C$13) {
if ($pc === 0) {
wait_3 = state._0;
asked_4 = a0;
if (typeof wait_3 === "object" && $isErr(wait_3)) return $fail(wait_3, null);
$2 = (($1 = wait_3.$plan) !== undefined ? $1 : $select(0, wait_3, "plan", 11));
if (typeof asked_4 === "object" && $isErr(asked_4)) return $fail(asked_4, null);
}
if (($3 = $pc === 0 ? join$63(1, null, $2, asked_4) : ($pc = 0, $v)) === $S) { $pc = 4; break $L; }
return ($4 = shown$66(1, null, new $V1(C$13, $spread([[null, wait_3, 12], ["plan", $3]])))) === $S ? $tailBody() : $4;
}
if (state === C$14.none) {
return C$14.none;
}
throw $noClause($c, [a0]);
}
return $keep(2, machine_Pending$0_Ask$r, $pc, [$s, a0, $c, state, plan, at, asked, limits, joined, sooner, wait, asked_2, limits_2, joined_2, wait_2, asked_3, wait_3, asked_4, $1, $2, $3, $4, $5, $6], null);
}
function machine_Pending$0_Cancel$($d, $s, $c) {
if ($d > $D) return $deep(2, machine_Pending$0_Cancel$r, [$s, $c]);
let state, plan, wait, wait_2, wait_3, $1, $2, $3, $pc = 0;
$L: {
state = $s.state;
if (state.k === C$10) {
plan = state._0;
if (typeof plan === "object" && $isErr(plan)) return $fail(plan, null);
return ($1 = cancelled$62($d + 1, null, plan)) === $S ? $tailBody() : $1;
}
if (state.k === C$11) {
wait = state._0;
if (!(($1 = wait.$plan) !== undefined)) {
if (typeof wait === "object" && $isErr(wait)) return $fail(wait, null);
$1 = (($2 = wait.$plan) !== undefined ? $2 : $select(0, wait, "plan", 13));
}
return ($3 = cancelled$62($d + 1, null, $1)) === $S ? $tailBody() : $3;
}
if (((state.k === C$12 && (wait_2 = state._0, true)) || (state.k === C$13 && (wait_2 = state._0, true)))) {
wait_3 = wait_2;
if (($1 = $perform($d + 1, E$2, 2, [], 14, true)) === $S) { $pc = 2; break $L; }
if (!(($1 = wait_3.$plan) !== undefined)) {
if (typeof wait_3 === "object" && $isErr(wait_3)) return $fail(wait_3, null);
$1 = (($2 = wait_3.$plan) !== undefined ? $2 : $select(0, wait_3, "plan", 15));
}
return ($3 = cancelled$62($d + 1, null, $1)) === $S ? $tailBody() : $3;
}
if (state === C$14.none) {
return C$14.none;
}
throw $noClause($c, []);
}
return $keep(2, machine_Pending$0_Cancel$r, $pc, [$s, $c, state, plan, wait, wait_2, wait_3, $1, $2, $3], null);
}
function machine_Pending$0_Cancel$r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, $s = $x[0], $c = $x[1], state = $x[2], plan = $x[3], wait = $x[4], wait_2 = $x[5], wait_3 = $x[6], $1 = $x[7], $2 = $x[8], $3 = $x[9];
$L: {
if ($pc === 0) {
state = $s.state;
if (state.k === C$10) {
plan = state._0;
if (typeof plan === "object" && $isErr(plan)) return $fail(plan, null);
return ($1 = cancelled$62(1, null, plan)) === $S ? $tailBody() : $1;
}
if (state.k === C$11) {
wait = state._0;
if (!(($1 = wait.$plan) !== undefined)) {
if (typeof wait === "object" && $isErr(wait)) return $fail(wait, null);
$1 = (($2 = wait.$plan) !== undefined ? $2 : $select(0, wait, "plan", 13));
}
return ($3 = cancelled$62(1, null, $1)) === $S ? $tailBody() : $3;
}
}
if ($pc !== 0 || ((state.k === C$12 && (wait_2 = state._0, true)) || (state.k === C$13 && (wait_2 = state._0, true)))) {
if ($pc === 0) {
wait_3 = wait_2;
}
if (($1 = $pc === 0 ? $perform(1, E$2, 2, [], 14, true) : ($pc = 0, $v)) === $S) { $pc = 2; break $L; }
if (!(($1 = wait_3.$plan) !== undefined)) {
if (typeof wait_3 === "object" && $isErr(wait_3)) return $fail(wait_3, null);
$1 = (($2 = wait_3.$plan) !== undefined ? $2 : $select(0, wait_3, "plan", 15));
}
return ($3 = cancelled$62(1, null, $1)) === $S ? $tailBody() : $3;
}
if (state === C$14.none) {
return C$14.none;
}
throw $noClause($c, []);
}
return $keep(2, machine_Pending$0_Cancel$r, $pc, [$s, $c, state, plan, wait, wait_2, wait_3, $1, $2, $3], null);
}
function machine_Pending$0_Tick$($d, $s, $c) {
if ($d > $D) return $deep(2, machine_Pending$0_Tick$r, [$s, $c]);
let state, s, plan, at, limits, wait, limits_2, now, longest, names, wait_2, limits_3, now_2, time, names_2, stopped, wait_3, limits_4, now_3, time_2, names_3, $1, $2, $3, $4, $5, $6, $7, $8, $9, $pc = 0;
$L: {
state = $s.state;
if (state.k === C$10) {
s = state;
plan = state._0;
at = state._1;
limits = $s.env[0];
if (($1 = $perform($d + 1, E$4, 0, [], 16, true)) === $S) { $pc = 1; break $L; }
if (typeof at === "object" && $isErr(at)) return $fail(at, null);
if ((typeof $1 === "number" && typeof at === "number" ? $1 < at : $.lt($1, at, 17))) {
if (typeof s === "object" && $isErr(s)) return $fail(s, null);
return s;
}
if (typeof plan === "object" && $isErr(plan)) return $fail(plan, null);
if (typeof limits === "object" && $isErr(limits)) return $fail(limits, null);
return ($2 = time_came$57($d + 1, null, plan, at, limits)) === $S ? $tailBody() : $2;
}
if (state.k === C$11) {
wait = state._0;
limits_2 = $s.env[0];
if (($1 = $perform($d + 1, E$1, 0, [], 18, true)) === $S) { $pc = 2; break $L; }
now = $1;
if (!(($1 = wait.$seen) !== undefined)) {
if (typeof wait === "object" && $isErr(wait)) return $fail(wait, null);
$1 = (($2 = wait.$seen) !== undefined ? $2 : $select(0, wait, "seen", 19));
}
if (typeof $1 === "object" && $isErr($1)) return $fail($1, null);
if ((typeof now !== "object" ? now !== $1 : $.ne(now, $1, 20))) {
if (($3 = $perform($d + 1, E$0, 2, [], 21, true)) === $S) { $pc = 3; break $L; }
}
if (($1 = new $List([], 0), typeof now !== "object" ? now === $1 : $.eq(now, $1, 22))) {
if (typeof limits_2 === "object" && $isErr(limits_2)) return $fail(limits_2, null);
return ($2 = quiet_over$59($d + 1, null, wait, "", limits_2)) === $S ? $tailBody() : $2;
}
if (($2 = $perform($d + 1, E$4, 0, [], 23, true)) === $S) { $pc = 4; break $L; }
$4 = (($3 = wait.$until) !== undefined ? $3 : $select(0, wait, "until", 24));
if (typeof $4 === "object" && $isErr($4)) return $fail($4, null);
if ((typeof $2 === "number" && typeof $4 === "number" ? $2 < $4 : $.lt($2, $4, 25))) {
if (typeof limits_2 === "object" && $isErr(limits_2)) return $fail(limits_2, null);
if (($5 = looked$65($d + 1, null, wait, now, limits_2)) === $S) { $pc = 5; break $L; }
return new $V1(C$11, $5);
}
if (!(($5 = limits_2.$quiet) !== undefined)) {
if (typeof limits_2 === "object" && $isErr(limits_2)) return $fail(limits_2, null);
$5 = (($6 = limits_2.$quiet) !== undefined ? $6 : $select(0, limits_2, "quiet", 26));
}
if (($7 = span$68($d + 1, null, $5)) === $S) { $pc = 6; break $L; }
if (($8 = $call($d + 1, $b.str_join, [now, ", "], 27, false)) === $S) { $pc = 7; break $L; }
$9 = new $T2($7, $8);
if (!($9 instanceof $T2)) throw $noMatch($9, "let", 28);
longest = $9._0;
names = $9._1;
if (typeof longest === "object" && $isErr(longest)) return $fail(longest, null);
if (typeof names === "object" && $isErr(names)) return $fail(names, null);
if (($5 = $perform($d + 1, E$5, 1, [("" + "restart: no quiet moment in " + $text(longest) + " (" + $text(names) + "); pausing what runs now")], 29, false)) === $S) { $pc = 8; break $L; }
return ($5 = quiet_over$59($d + 1, null, wait, " (none came; gave up)", limits_2)) === $S ? $tailBody() : $5;
}
if (state.k === C$12) {
wait_2 = state._0;
limits_3 = $s.env[0];
if (typeof wait_2 === "object" && $isErr(wait_2)) return $fail(wait_2, null);
if (($1 = still_busy$64($d + 1, null, wait_2)) === $S) { $pc = 9; break $L; }
now_2 = $1;
if (($1 = new $List([], 0), typeof now_2 !== "object" ? now_2 === $1 : $.eq(now_2, $1, 30))) {
return ($2 = restart_now$61($d + 1, null, wait_2, "all paused")) === $S ? $tailBody() : $2;
}
if (($2 = $perform($d + 1, E$4, 0, [], 31, true)) === $S) { $pc = 10; break $L; }
$4 = (($3 = wait_2.$until) !== undefined ? $3 : $select(0, wait_2, "until", 32));
if (typeof $4 === "object" && $isErr($4)) return $fail($4, null);
if ((typeof $2 === "number" && typeof $4 === "number" ? $2 < $4 : $.lt($2, $4, 33))) {
if (typeof limits_3 === "object" && $isErr(limits_3)) return $fail(limits_3, null);
if (($5 = looked$65($d + 1, null, wait_2, now_2, limits_3)) === $S) { $pc = 11; break $L; }
return new $V1(C$12, $5);
}
if (!(($5 = limits_3.$pause) !== undefined)) {
if (typeof limits_3 === "object" && $isErr(limits_3)) return $fail(limits_3, null);
$5 = (($6 = limits_3.$pause) !== undefined ? $6 : $select(0, limits_3, "pause", 34));
}
if (($7 = span$68($d + 1, null, $5)) === $S) { $pc = 12; break $L; }
if (($8 = $call($d + 1, $b.str_join, [now_2, ", "], 35, false)) === $S) { $pc = 13; break $L; }
$9 = new $T2($7, $8);
if (!($9 instanceof $T2)) throw $noMatch($9, "let", 36);
time = $9._0;
names_2 = $9._1;
if (typeof time === "object" && $isErr(time)) return $fail(time, null);
if (typeof names_2 === "object" && $isErr(names_2)) return $fail(names_2, null);
if (($5 = $perform($d + 1, E$5, 1, [("" + "restart: still busy " + $text(time) + " after pausing (" + $text(names_2) + "); stopping it")], 37, false)) === $S) { $pc = 14; break $L; }
if (($5 = $perform($d + 1, E$2, 1, [], 38, true)) === $S) { $pc = 15; break $L; }
if (($5 = $perform($d + 1, E$4, 0, [], 39, true)) === $S) { $pc = 16; break $L; }
stopped = $5;
if (typeof stopped === "number" && typeof ($6 = limits_3.$stop) === "number" && ($7 = stopped + $6) <= 9007199254740991 && $7 >= -9007199254740991) {
$5 = $7;
} else {
$9 = (($8 = limits_3.$stop) !== undefined ? $8 : $select(0, limits_3, "stop", 40));
if (typeof $9 === "object" && $isErr($9)) return $fail($9, null);
$5 = $.add(stopped, $9, 41);
}
return new $V1(C$13, $spread([[null, wait_2, 42], ["seen", now_2], ["look", stopped], ["until", $5]]));
}
if (state.k === C$13) {
wait_3 = state._0;
limits_4 = $s.env[0];
if (typeof wait_3 === "object" && $isErr(wait_3)) return $fail(wait_3, null);
if (($1 = still_busy$64($d + 1, null, wait_3)) === $S) { $pc = 17; break $L; }
now_3 = $1;
if (($1 = new $List([], 0), typeof now_3 !== "object" ? now_3 === $1 : $.eq(now_3, $1, 43))) {
return ($2 = restart_now$61($d + 1, null, wait_3, "all paused")) === $S ? $tailBody() : $2;
}
if (($2 = $perform($d + 1, E$4, 0, [], 44, true)) === $S) { $pc = 18; break $L; }
$4 = (($3 = wait_3.$until) !== undefined ? $3 : $select(0, wait_3, "until", 45));
if (typeof $4 === "object" && $isErr($4)) return $fail($4, null);
if ((typeof $2 === "number" && typeof $4 === "number" ? $2 < $4 : $.lt($2, $4, 46))) {
if (typeof limits_4 === "object" && $isErr(limits_4)) return $fail(limits_4, null);
if (($5 = looked$65($d + 1, null, wait_3, now_3, limits_4)) === $S) { $pc = 19; break $L; }
return new $V1(C$13, $5);
}
if (!(($5 = limits_4.$stop) !== undefined)) {
if (typeof limits_4 === "object" && $isErr(limits_4)) return $fail(limits_4, null);
$5 = (($6 = limits_4.$stop) !== undefined ? $6 : $select(0, limits_4, "stop", 47));
}
if (($7 = span$68($d + 1, null, $5)) === $S) { $pc = 20; break $L; }
if (($8 = $call($d + 1, $b.str_join, [now_3, ", "], 48, false)) === $S) { $pc = 21; break $L; }
$9 = new $T2($7, $8);
if (!($9 instanceof $T2)) throw $noMatch($9, "let", 49);
time_2 = $9._0;
names_3 = $9._1;
if (typeof time_2 === "object" && $isErr(time_2)) return $fail(time_2, null);
if (typeof names_3 === "object" && $isErr(names_3)) return $fail(names_3, null);
if (($5 = $perform($d + 1, E$5, 1, [("" + "still busy " + $text(time_2) + " after stopping (" + $text(names_3) + "); restarting anyway")], 50, false)) === $S) { $pc = 22; break $L; }
return ($5 = restart_now$61($d + 1, null, wait_3, "stop timeout")) === $S ? $tailBody() : $5;
}
if (state === C$14.none) {
return C$14.none;
}
throw $noClause($c, []);
}
return $keep(2, machine_Pending$0_Tick$r, $pc, [$s, $c, state, s, plan, at, limits, wait, limits_2, now, longest, names, wait_2, limits_3, now_2, time, names_2, stopped, wait_3, limits_4, now_3, time_2, names_3, $1, $2, $3, $4, $5, $6, $7, $8, $9], null);
}
function machine_Pending$0_Tick$r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, $s = $x[0], $c = $x[1], state = $x[2], s = $x[3], plan = $x[4], at = $x[5], limits = $x[6], wait = $x[7], limits_2 = $x[8], now = $x[9], longest = $x[10], names = $x[11], wait_2 = $x[12], limits_3 = $x[13], now_2 = $x[14], time = $x[15], names_2 = $x[16], stopped = $x[17], wait_3 = $x[18], limits_4 = $x[19], now_3 = $x[20], time_2 = $x[21], names_3 = $x[22], $1 = $x[23], $2 = $x[24], $3 = $x[25], $4 = $x[26], $5 = $x[27], $6 = $x[28], $7 = $x[29], $8 = $x[30], $9 = $x[31];
$L: {
if ($pc === 0) {
state = $s.state;
}
if ($pc <= 1) {
if ($pc !== 0 || state.k === C$10) {
if ($pc === 0) {
s = state;
plan = state._0;
at = state._1;
limits = $s.env[0];
}
if (($1 = $pc === 0 ? $perform(1, E$4, 0, [], 16, true) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
if (typeof at === "object" && $isErr(at)) return $fail(at, null);
if ((typeof $1 === "number" && typeof at === "number" ? $1 < at : $.lt($1, at, 17))) {
if (typeof s === "object" && $isErr(s)) return $fail(s, null);
return s;
}
if (typeof plan === "object" && $isErr(plan)) return $fail(plan, null);
if (typeof limits === "object" && $isErr(limits)) return $fail(limits, null);
return ($2 = time_came$57(1, null, plan, at, limits)) === $S ? $tailBody() : $2;
}
}
if ($pc <= 8) {
if ($pc !== 0 || state.k === C$11) {
if ($pc === 0) {
wait = state._0;
limits_2 = $s.env[0];
}
if ($pc <= 2) {
if (($1 = $pc === 0 ? $perform(1, E$1, 0, [], 18, true) : ($pc = 0, $v)) === $S) { $pc = 2; break $L; }
}
if ($pc === 0) {
now = $1;
if (!(($1 = wait.$seen) !== undefined)) {
if (typeof wait === "object" && $isErr(wait)) return $fail(wait, null);
$1 = (($2 = wait.$seen) !== undefined ? $2 : $select(0, wait, "seen", 19));
}
if (typeof $1 === "object" && $isErr($1)) return $fail($1, null);
}
if ($pc <= 3) {
if ($pc !== 0 || (typeof now !== "object" ? now !== $1 : $.ne(now, $1, 20))) {
if (($3 = $pc === 0 ? $perform(1, E$0, 2, [], 21, true) : ($pc = 0, $v)) === $S) { $pc = 3; break $L; }
}
}
if ($pc === 0) {
if (($1 = new $List([], 0), typeof now !== "object" ? now === $1 : $.eq(now, $1, 22))) {
if (typeof limits_2 === "object" && $isErr(limits_2)) return $fail(limits_2, null);
return ($2 = quiet_over$59(1, null, wait, "", limits_2)) === $S ? $tailBody() : $2;
}
}
if ($pc <= 4) {
if (($2 = $pc === 0 ? $perform(1, E$4, 0, [], 23, true) : ($pc = 0, $v)) === $S) { $pc = 4; break $L; }
}
if ($pc === 0) {
$4 = (($3 = wait.$until) !== undefined ? $3 : $select(0, wait, "until", 24));
if (typeof $4 === "object" && $isErr($4)) return $fail($4, null);
}
if ($pc <= 5) {
if ($pc !== 0 || (typeof $2 === "number" && typeof $4 === "number" ? $2 < $4 : $.lt($2, $4, 25))) {
if ($pc === 0) {
if (typeof limits_2 === "object" && $isErr(limits_2)) return $fail(limits_2, null);
}
if (($5 = $pc === 0 ? looked$65(1, null, wait, now, limits_2) : ($pc = 0, $v)) === $S) { $pc = 5; break $L; }
return new $V1(C$11, $5);
}
}
if ($pc === 0) {
if (!(($5 = limits_2.$quiet) !== undefined)) {
if (typeof limits_2 === "object" && $isErr(limits_2)) return $fail(limits_2, null);
$5 = (($6 = limits_2.$quiet) !== undefined ? $6 : $select(0, limits_2, "quiet", 26));
}
}
if ($pc <= 6) {
if (($7 = $pc === 0 ? span$68(1, null, $5) : ($pc = 0, $v)) === $S) { $pc = 6; break $L; }
}
if ($pc <= 7) {
if (($8 = $pc === 0 ? $call(1, $b.str_join, [now, ", "], 27, false) : ($pc = 0, $v)) === $S) { $pc = 7; break $L; }
}
if ($pc === 0) {
$9 = new $T2($7, $8);
if (!($9 instanceof $T2)) throw $noMatch($9, "let", 28);
longest = $9._0;
names = $9._1;
if (typeof longest === "object" && $isErr(longest)) return $fail(longest, null);
if (typeof names === "object" && $isErr(names)) return $fail(names, null);
}
if (($5 = $pc === 0 ? $perform(1, E$5, 1, [("" + "restart: no quiet moment in " + $text(longest) + " (" + $text(names) + "); pausing what runs now")], 29, false) : ($pc = 0, $v)) === $S) { $pc = 8; break $L; }
return ($5 = quiet_over$59(1, null, wait, " (none came; gave up)", limits_2)) === $S ? $tailBody() : $5;
}
}
if ($pc <= 16) {
if ($pc !== 0 || state.k === C$12) {
if ($pc === 0) {
wait_2 = state._0;
limits_3 = $s.env[0];
if (typeof wait_2 === "object" && $isErr(wait_2)) return $fail(wait_2, null);
}
if ($pc <= 9) {
if (($1 = $pc === 0 ? still_busy$64(1, null, wait_2) : ($pc = 0, $v)) === $S) { $pc = 9; break $L; }
}
if ($pc === 0) {
now_2 = $1;
if (($1 = new $List([], 0), typeof now_2 !== "object" ? now_2 === $1 : $.eq(now_2, $1, 30))) {
return ($2 = restart_now$61(1, null, wait_2, "all paused")) === $S ? $tailBody() : $2;
}
}
if ($pc <= 10) {
if (($2 = $pc === 0 ? $perform(1, E$4, 0, [], 31, true) : ($pc = 0, $v)) === $S) { $pc = 10; break $L; }
}
if ($pc === 0) {
$4 = (($3 = wait_2.$until) !== undefined ? $3 : $select(0, wait_2, "until", 32));
if (typeof $4 === "object" && $isErr($4)) return $fail($4, null);
}
if ($pc <= 11) {
if ($pc !== 0 || (typeof $2 === "number" && typeof $4 === "number" ? $2 < $4 : $.lt($2, $4, 33))) {
if ($pc === 0) {
if (typeof limits_3 === "object" && $isErr(limits_3)) return $fail(limits_3, null);
}
if (($5 = $pc === 0 ? looked$65(1, null, wait_2, now_2, limits_3) : ($pc = 0, $v)) === $S) { $pc = 11; break $L; }
return new $V1(C$12, $5);
}
}
if ($pc === 0) {
if (!(($5 = limits_3.$pause) !== undefined)) {
if (typeof limits_3 === "object" && $isErr(limits_3)) return $fail(limits_3, null);
$5 = (($6 = limits_3.$pause) !== undefined ? $6 : $select(0, limits_3, "pause", 34));
}
}
if ($pc <= 12) {
if (($7 = $pc === 0 ? span$68(1, null, $5) : ($pc = 0, $v)) === $S) { $pc = 12; break $L; }
}
if ($pc <= 13) {
if (($8 = $pc === 0 ? $call(1, $b.str_join, [now_2, ", "], 35, false) : ($pc = 0, $v)) === $S) { $pc = 13; break $L; }
}
if ($pc === 0) {
$9 = new $T2($7, $8);
if (!($9 instanceof $T2)) throw $noMatch($9, "let", 36);
time = $9._0;
names_2 = $9._1;
if (typeof time === "object" && $isErr(time)) return $fail(time, null);
if (typeof names_2 === "object" && $isErr(names_2)) return $fail(names_2, null);
}
if ($pc <= 14) {
if (($5 = $pc === 0 ? $perform(1, E$5, 1, [("" + "restart: still busy " + $text(time) + " after pausing (" + $text(names_2) + "); stopping it")], 37, false) : ($pc = 0, $v)) === $S) { $pc = 14; break $L; }
}
if ($pc <= 15) {
if (($5 = $pc === 0 ? $perform(1, E$2, 1, [], 38, true) : ($pc = 0, $v)) === $S) { $pc = 15; break $L; }
}
if (($5 = $pc === 0 ? $perform(1, E$4, 0, [], 39, true) : ($pc = 0, $v)) === $S) { $pc = 16; break $L; }
stopped = $5;
if (typeof stopped === "number" && typeof ($6 = limits_3.$stop) === "number" && ($7 = stopped + $6) <= 9007199254740991 && $7 >= -9007199254740991) {
$5 = $7;
} else {
$9 = (($8 = limits_3.$stop) !== undefined ? $8 : $select(0, limits_3, "stop", 40));
if (typeof $9 === "object" && $isErr($9)) return $fail($9, null);
$5 = $.add(stopped, $9, 41);
}
return new $V1(C$13, $spread([[null, wait_2, 42], ["seen", now_2], ["look", stopped], ["until", $5]]));
}
}
if ($pc !== 0 || state.k === C$13) {
if ($pc === 0) {
wait_3 = state._0;
limits_4 = $s.env[0];
if (typeof wait_3 === "object" && $isErr(wait_3)) return $fail(wait_3, null);
}
if ($pc <= 17) {
if (($1 = $pc === 0 ? still_busy$64(1, null, wait_3) : ($pc = 0, $v)) === $S) { $pc = 17; break $L; }
}
if ($pc === 0) {
now_3 = $1;
if (($1 = new $List([], 0), typeof now_3 !== "object" ? now_3 === $1 : $.eq(now_3, $1, 43))) {
return ($2 = restart_now$61(1, null, wait_3, "all paused")) === $S ? $tailBody() : $2;
}
}
if ($pc <= 18) {
if (($2 = $pc === 0 ? $perform(1, E$4, 0, [], 44, true) : ($pc = 0, $v)) === $S) { $pc = 18; break $L; }
}
if ($pc === 0) {
$4 = (($3 = wait_3.$until) !== undefined ? $3 : $select(0, wait_3, "until", 45));
if (typeof $4 === "object" && $isErr($4)) return $fail($4, null);
}
if ($pc <= 19) {
if ($pc !== 0 || (typeof $2 === "number" && typeof $4 === "number" ? $2 < $4 : $.lt($2, $4, 46))) {
if ($pc === 0) {
if (typeof limits_4 === "object" && $isErr(limits_4)) return $fail(limits_4, null);
}
if (($5 = $pc === 0 ? looked$65(1, null, wait_3, now_3, limits_4) : ($pc = 0, $v)) === $S) { $pc = 19; break $L; }
return new $V1(C$13, $5);
}
}
if ($pc === 0) {
if (!(($5 = limits_4.$stop) !== undefined)) {
if (typeof limits_4 === "object" && $isErr(limits_4)) return $fail(limits_4, null);
$5 = (($6 = limits_4.$stop) !== undefined ? $6 : $select(0, limits_4, "stop", 47));
}
}
if ($pc <= 20) {
if (($7 = $pc === 0 ? span$68(1, null, $5) : ($pc = 0, $v)) === $S) { $pc = 20; break $L; }
}
if ($pc <= 21) {
if (($8 = $pc === 0 ? $call(1, $b.str_join, [now_3, ", "], 48, false) : ($pc = 0, $v)) === $S) { $pc = 21; break $L; }
}
if ($pc === 0) {
$9 = new $T2($7, $8);
if (!($9 instanceof $T2)) throw $noMatch($9, "let", 49);
time_2 = $9._0;
names_3 = $9._1;
if (typeof time_2 === "object" && $isErr(time_2)) return $fail(time_2, null);
if (typeof names_3 === "object" && $isErr(names_3)) return $fail(names_3, null);
}
if (($5 = $pc === 0 ? $perform(1, E$5, 1, [("" + "still busy " + $text(time_2) + " after stopping (" + $text(names_3) + "); restarting anyway")], 50, false) : ($pc = 0, $v)) === $S) { $pc = 22; break $L; }
return ($5 = restart_now$61(1, null, wait_3, "stop timeout")) === $S ? $tailBody() : $5;
}
if (state === C$14.none) {
return C$14.none;
}
throw $noClause($c, []);
}
return $keep(2, machine_Pending$0_Tick$r, $pc, [$s, $c, state, s, plan, at, limits, wait, limits_2, now, longest, names, wait_2, limits_3, now_2, time, names_2, stopped, wait_3, limits_4, now_3, time_2, names_3, $1, $2, $3, $4, $5, $6, $7, $8, $9], null);
}
function machine_Pending$0_Wake$($d, $s, $c) {
if ($d > $D) return $deep(2, machine_Pending$0_Wake$r, [$s, $c]);
let state, s, at, wait, s_2, wait_2, $1, $2, $3, $4, $pc = 0;
$L: {
state = $s.state;
if (state.k === C$10) {
s = state;
at = state._1;
if (typeof s === "object" && $isErr(s)) return $fail(s, null);
if (typeof at === "object" && $isErr(at)) return $fail(at, null);
return $reply(1, new $T2(s, at), 51);
}
if (((state.k === C$11 && (wait = state._0, true)) || (state.k === C$12 && (wait = state._0, true)) || (state.k === C$13 && (wait = state._0, true)))) {
s_2 = state;
wait_2 = wait;
if (typeof s_2 === "object" && $isErr(s_2)) return $fail(s_2, null);
if (!(($1 = wait_2.$look) !== undefined)) {
if (typeof wait_2 === "object" && $isErr(wait_2)) return $fail(wait_2, null);
$1 = (($2 = wait_2.$look) !== undefined ? $2 : $select(0, wait_2, "look", 52));
}
if (($4 = min$2($d + 1, null, $1, (($3 = wait_2.$until) !== undefined ? $3 : $select(0, wait_2, "until", 53)))) === $S) { $pc = 1; break $L; }
return $reply(1, new $T2(s_2, $4), 54);
}
if (state === C$14.none) {
return $fail(C$17.none, null);
return $U;
}
throw $noClause($c, []);
}
return $keep(2, machine_Pending$0_Wake$r, $pc, [$s, $c, state, s, at, wait, s_2, wait_2, $1, $2, $3, $4], null);
}
function machine_Pending$0_Wake$r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, $s = $x[0], $c = $x[1], state = $x[2], s = $x[3], at = $x[4], wait = $x[5], s_2 = $x[6], wait_2 = $x[7], $1 = $x[8], $2 = $x[9], $3 = $x[10], $4 = $x[11];
$L: {
if ($pc === 0) {
state = $s.state;
if (state.k === C$10) {
s = state;
at = state._1;
if (typeof s === "object" && $isErr(s)) return $fail(s, null);
if (typeof at === "object" && $isErr(at)) return $fail(at, null);
return $reply(1, new $T2(s, at), 51);
}
}
if ($pc !== 0 || ((state.k === C$11 && (wait = state._0, true)) || (state.k === C$12 && (wait = state._0, true)) || (state.k === C$13 && (wait = state._0, true)))) {
if ($pc === 0) {
s_2 = state;
wait_2 = wait;
if (typeof s_2 === "object" && $isErr(s_2)) return $fail(s_2, null);
if (!(($1 = wait_2.$look) !== undefined)) {
if (typeof wait_2 === "object" && $isErr(wait_2)) return $fail(wait_2, null);
$1 = (($2 = wait_2.$look) !== undefined ? $2 : $select(0, wait_2, "look", 52));
}
}
if (($4 = $pc === 0 ? min$2(1, null, $1, (($3 = wait_2.$until) !== undefined ? $3 : $select(0, wait_2, "until", 53))) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
return $reply(1, new $T2(s_2, $4), 54);
}
if (state === C$14.none) {
return $fail(C$17.none, null);
return $U;
}
throw $noClause($c, []);
}
return $keep(2, machine_Pending$0_Wake$r, $pc, [$s, $c, state, s, at, wait, s_2, wait_2, $1, $2, $3, $4], null);
}
function given$9169($d, $s) {
if ($d > $D) return $deep(2, given$9169r, [$s]);
let at, more, $1, $2, $3, $4, $pc = 0;
$L: {
$B1: for (;;) {
if (($2 = $perform($d + 1, E$6, 3, [], 56, true)) === $S) { $pc = 3; break $L; }
$M2: {
if ($2.k === $ERR && $2._0 === C$17.none) {
return $return($U, $s[0]);
break $M2;
}
if ($2.k === $OK) {
at = $2._0;
if (typeof at === "object" && $isErr(at)) return $fail(at, $s[0]);
if (($3 = $perform($d + 1, E$0, 0, [at], 57, false)) === $S) { $pc = 4; break $L; }
$M3: {
if ($3.k === C$4) {
more = $3._0;
if (typeof more === "object" && $isErr(more)) return $fail(more, $s[0]);
if (($4 = $perform($d + 1, E$6, 0, [more], 58, false)) === $S) { $pc = 5; break $L; }
break $M3;
}
if ($3 === C$5.none) {
if (($4 = $perform($d + 1, E$6, 1, [], 59, true)) === $S) { $pc = 6; break $L; }
break $M3;
}
if ($3 === C$6.none) {
if (($4 = $perform($d + 1, E$6, 2, [], 60, true)) === $S) { $pc = 7; break $L; }
break $M3;
}
throw $noMatch($3, "match", 61);
}
break $M2;
}
throw $noMatch($2, "match", 62);
}
}
return $1;
}
return $keep(2, given$9169r, $pc, [$s, at, more, $1, $2, $3, $4], null, $s[0]);
}
function given$9169r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, $s = $x[0], at = $x[1], more = $x[2], $1 = $x[3], $2 = $x[4], $3 = $x[5], $4 = $x[6];
$L: {
$B1: for (;;) {
if ($pc <= 3) {
if (($2 = $pc === 0 ? $perform(1, E$6, 3, [], 56, true) : ($pc = 0, $v)) === $S) { $pc = 3; break $L; }
}
$M2: {
if ($pc === 0) {
if ($2.k === $ERR && $2._0 === C$17.none) {
return $return($U, $s[0]);
break $M2;
}
}
if ($pc !== 0 || $2.k === $OK) {
if ($pc === 0) {
at = $2._0;
if (typeof at === "object" && $isErr(at)) return $fail(at, $s[0]);
}
if ($pc <= 4) {
if (($3 = $pc === 0 ? $perform(1, E$0, 0, [at], 57, false) : ($pc = 0, $v)) === $S) { $pc = 4; break $L; }
}
$M3: {
if ($pc <= 5) {
if ($pc !== 0 || $3.k === C$4) {
if ($pc === 0) {
more = $3._0;
if (typeof more === "object" && $isErr(more)) return $fail(more, $s[0]);
}
if (($4 = $pc === 0 ? $perform(1, E$6, 0, [more], 58, false) : ($pc = 0, $v)) === $S) { $pc = 5; break $L; }
break $M3;
}
}
if ($pc <= 6) {
if ($pc !== 0 || $3 === C$5.none) {
if (($4 = $pc === 0 ? $perform(1, E$6, 1, [], 59, true) : ($pc = 0, $v)) === $S) { $pc = 6; break $L; }
break $M3;
}
}
if ($pc !== 0 || $3 === C$6.none) {
if (($4 = $pc === 0 ? $perform(1, E$6, 2, [], 60, true) : ($pc = 0, $v)) === $S) { $pc = 7; break $L; }
break $M3;
}
throw $noMatch($3, "match", 61);
}
break $M2;
}
throw $noMatch($2, "match", 62);
}
}
return $1;
}
return $keep(2, given$9169r, $pc, [$s, at, more, $1, $2, $3, $4], null, $s[0]);
}
function restart$70($d, $s, limits, asked) {
if ($d > $D) return $deep(1, restart$70r, [limits, asked]);
let $1, $2, $pc = 0, $an = null;
$L: {
if (typeof asked === "object" && $isErr(asked)) return $Err(asked);
if (typeof limits === "object" && $isErr(limits)) return $Err(limits);
if (($2 = $call($d + 1, D$0, [asked, limits], 55, false)) === $S) { $pc = 1; break $L; }
if (($1 = $given($d + 1, $2, given$9169, [$an ??= {}], null, null, 63)) === $S) { $pc = 2; break $L; }
return $ret($1);
}
return $keep(1, restart$70r, $pc, [limits, asked, $1, $2], $an);
}
function restart$70r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, limits = $x[0], asked = $x[1], $1 = $x[2], $2 = $x[3], $an = $f.anchor;
$L: {
if ($pc === 0) {
if (typeof asked === "object" && $isErr(asked)) return $Err(asked);
if (typeof limits === "object" && $isErr(limits)) return $Err(limits);
}
if ($pc <= 1) {
if (($2 = $pc === 0 ? $call(1, D$0, [asked, limits], 55, false) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
}
if (($1 = $pc === 0 ? $given(1, $2, given$9169, [$an ??= {}], null, null, 63) : ($pc = 0, $v)) === $S) { $pc = 2; break $L; }
return $ret($1);
}
return $keep(1, restart$70r, $pc, [limits, asked, $1, $2], $an);
}
function min$2($d, $s, a, b) {
let $1;
if (typeof b === "number" && typeof a === "number") {
$1 = b < a;
} else {
if (typeof b === "object" && $isErr(b)) return $Err(b);
if (typeof a === "object" && $isErr(a)) return $Err(a);
$1 = $.lt(b, a, 64);
}
if ($1) {
return b;
}
return a;
}
function two$69($d, $s, big, unit, small, smaller) {
if (typeof small === "object" && $isErr(small)) return $Err(small);
if (small === 0) {
if (typeof big === "object" && $isErr(big)) return $Err(big);
if (typeof unit === "object" && $isErr(unit)) return $Err(unit);
return ("" + $text(big) + $text(unit));
}
if (typeof big === "object" && $isErr(big)) return $Err(big);
if (typeof unit === "object" && $isErr(unit)) return $Err(unit);
if (typeof smaller === "object" && $isErr(smaller)) return $Err(smaller);
return ("" + $text(big) + $text(unit) + " " + $text(small) + $text(smaller));
}
function span$68($d, $s, ms) {
if ($d > $D) return $deep(1, span$68r, [ms]);
let s, $1, $2, $3, $pc = 0;
$L: {
if (typeof ms === "object" && $isErr(ms)) return $Err(ms);
if (($1 = max$3($d + 1, null, ms, 0)) === $S) { $pc = 1; break $L; }
s = ($3 = (typeof $1 === "number" && ($2 = $1 + 500) <= 9007199254740991 ? $2 : $.add($1, 500, 65)), typeof $3 === "number" ? Math.trunc($3 / 1000) : $.div($3, 1000, 66));
if ((typeof s === "number" ? s < 60 : $.lt(s, 60, 67))) {
return ("" + $text(s) + "s");
}
if ((typeof s === "number" ? s < 3600 : $.lt(s, 3600, 68))) {
return ($1 = two$69($d + 1, null, (typeof s === "number" ? Math.trunc(s / 60) : $.div(s, 60, 69)), "m", (typeof s === "number" ? s % 60 : $.rem(s, 60, 70)), "s")) === $S ? $tail() : $1;
}
return ($2 = two$69($d + 1, null, (typeof s === "number" ? Math.trunc(s / 3600) : $.div(s, 3600, 71)), "h", ($1 = (typeof s === "number" ? s % 3600 : $.rem(s, 3600, 72)), typeof $1 === "number" ? Math.trunc($1 / 60) : $.div($1, 60, 73)), "m")) === $S ? $tail() : $2;
}
return $keep(1, span$68r, $pc, [ms, s, $1, $2, $3], null);
}
function span$68r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, ms = $x[0], s = $x[1], $1 = $x[2], $2 = $x[3], $3 = $x[4];
$L: {
if ($pc === 0) {
if (typeof ms === "object" && $isErr(ms)) return $Err(ms);
}
if (($1 = $pc === 0 ? max$3(1, null, ms, 0) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
s = ($3 = (typeof $1 === "number" && ($2 = $1 + 500) <= 9007199254740991 ? $2 : $.add($1, 500, 65)), typeof $3 === "number" ? Math.trunc($3 / 1000) : $.div($3, 1000, 66));
if ((typeof s === "number" ? s < 60 : $.lt(s, 60, 67))) {
return ("" + $text(s) + "s");
}
if ((typeof s === "number" ? s < 3600 : $.lt(s, 3600, 68))) {
return ($1 = two$69(1, null, (typeof s === "number" ? Math.trunc(s / 60) : $.div(s, 60, 69)), "m", (typeof s === "number" ? s % 60 : $.rem(s, 60, 70)), "s")) === $S ? $tail() : $1;
}
return ($2 = two$69(1, null, (typeof s === "number" ? Math.trunc(s / 3600) : $.div(s, 3600, 71)), "h", ($1 = (typeof s === "number" ? s % 3600 : $.rem(s, 3600, 72)), typeof $1 === "number" ? Math.trunc($1 / 60) : $.div($1, 60, 73)), "m")) === $S ? $tail() : $2;
}
return $keep(1, span$68r, $pc, [ms, s, $1, $2, $3], null);
}
function max$3($d, $s, a, b) {
let $1;
if (typeof b === "number" && typeof a === "number") {
$1 = b > a;
} else {
if (typeof b === "object" && $isErr(b)) return $Err(b);
if (typeof a === "object" && $isErr(a)) return $Err(a);
$1 = $.gt(b, a, 74);
}
if ($1) {
return b;
}
return a;
}
function show$67($d, $s, step, plan, at, deadline) {
if ($d > $D) return $deep(1, show$67r, [step, plan, at, deadline]);
let $1, $2, $3, $4, $5, $6, $7, $8, $pc = 0;
$L: {
if (typeof step === "object" && $isErr(step)) return $Err(step);
if (!(($2 = plan.$reason) !== undefined)) {
if (typeof plan === "object" && $isErr(plan)) return $Err(plan);
$2 = (($3 = plan.$reason) !== undefined ? $3 : $select(0, plan, "reason", 75));
}
$7 = ($4 = $2, typeof $4 === "object" && $keeps($4) && ($loans = $tokens), $4);$8 = ($6 = (($5 = plan.$asked) !== undefined ? $5 : $select(0, plan, "asked", 76)), typeof $6 === "object" && $keeps($6) && ($loans = $tokens), $6);
if (typeof at === "object" && $isErr(at)) return $Err(at);
if (typeof deadline === "object" && $isErr(deadline)) return $Err(deadline);
if (($1 = $perform($d + 1, E$0, 1, [new R$0($8, at, deadline, $7, step, 0)], 77, false)) === $S) { $pc = 1; break $L; }
return $1;
}
return $keep(1, show$67r, $pc, [step, plan, at, deadline, $1, $2, $3, $4, $5, $6, $7, $8], null);
}
function show$67r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, step = $x[0], plan = $x[1], at = $x[2], deadline = $x[3], $1 = $x[4], $2 = $x[5], $3 = $x[6], $4 = $x[7], $5 = $x[8], $6 = $x[9], $7 = $x[10], $8 = $x[11];
$L: {
if ($pc === 0) {
if (typeof step === "object" && $isErr(step)) return $Err(step);
if (!(($2 = plan.$reason) !== undefined)) {
if (typeof plan === "object" && $isErr(plan)) return $Err(plan);
$2 = (($3 = plan.$reason) !== undefined ? $3 : $select(0, plan, "reason", 75));
}
$7 = ($4 = $2, typeof $4 === "object" && $keeps($4) && ($loans = $tokens), $4);$8 = ($6 = (($5 = plan.$asked) !== undefined ? $5 : $select(0, plan, "asked", 76)), typeof $6 === "object" && $keeps($6) && ($loans = $tokens), $6);
if (typeof at === "object" && $isErr(at)) return $Err(at);
if (typeof deadline === "object" && $isErr(deadline)) return $Err(deadline);
}
if (($1 = $pc === 0 ? $perform(1, E$0, 1, [new R$0($8, at, deadline, $7, step, 0)], 77, false) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
return $1;
}
return $keep(1, show$67r, $pc, [step, plan, at, deadline, $1, $2, $3, $4, $5, $6, $7, $8], null);
}
function shown$66($d, $s, phase) {
if ($d > $D) return $deep(1, shown$66r, [phase]);
let plan, at, wait, wait_2, wait_3, $1, $2, $3, $4, $5, $6, $7, $pc = 0;
$L: {
if (typeof phase === "object" && $isErr(phase)) return $Err(phase);
$M1: {
if (phase.k === C$10) {
plan = phase._0;
at = phase._1;
if (typeof plan === "object" && $isErr(plan)) return $Err(plan);
if (typeof at === "object" && $isErr(at)) return $Err(at);
if (($1 = show$67($d + 1, null, C$7.none, plan, new $V1($SOME, at), C$3.none)) === $S) { $pc = 1; break $L; }
break $M1;
}
if (phase.k === C$11) {
wait = phase._0;
if (!(($1 = wait.$plan) !== undefined)) {
if (typeof wait === "object" && $isErr(wait)) return $Err(wait);
$1 = (($2 = wait.$plan) !== undefined ? $2 : $select(0, wait, "plan", 78));
}
$4 = (($3 = wait.$plan) !== undefined ? $3 : $select(0, wait, "plan", 79));
if (typeof $4 === "object" && $isErr($4)) return $Err($4);
if (($7 = show$67($d + 1, null, C$8.none, $1, (($5 = $4.$at) !== undefined ? $5 : $select(0, $4, "at", 80)), new $V1($SOME, (($6 = wait.$deadline) !== undefined ? $6 : $select(0, wait, "deadline", 81))))) === $S) { $pc = 2; break $L; }
break $M1;
}
if (((phase.k === C$12 && (wait_2 = phase._0, true)) || (phase.k === C$13 && (wait_2 = phase._0, true)))) {
wait_3 = wait_2;
if (!(($1 = wait_3.$plan) !== undefined)) {
if (typeof wait_3 === "object" && $isErr(wait_3)) return $Err(wait_3);
$1 = (($2 = wait_3.$plan) !== undefined ? $2 : $select(0, wait_3, "plan", 82));
}
$4 = (($3 = wait_3.$plan) !== undefined ? $3 : $select(0, wait_3, "plan", 83));
if (typeof $4 === "object" && $isErr($4)) return $Err($4);
if (($7 = show$67($d + 1, null, C$9.none, $1, (($5 = $4.$at) !== undefined ? $5 : $select(0, $4, "at", 84)), new $V1($SOME, (($6 = wait_3.$deadline) !== undefined ? $6 : $select(0, wait_3, "deadline", 85))))) === $S) { $pc = 3; break $L; }
break $M1;
}
if (phase === C$14.none) {
break $M1;
}
throw $noMatch(phase, "match", 86);
}
return phase;
}
return $keep(1, shown$66r, $pc, [phase, plan, at, wait, wait_2, wait_3, $1, $2, $3, $4, $5, $6, $7], null);
}
function shown$66r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, phase = $x[0], plan = $x[1], at = $x[2], wait = $x[3], wait_2 = $x[4], wait_3 = $x[5], $1 = $x[6], $2 = $x[7], $3 = $x[8], $4 = $x[9], $5 = $x[10], $6 = $x[11], $7 = $x[12];
$L: {
if ($pc === 0) {
if (typeof phase === "object" && $isErr(phase)) return $Err(phase);
}
$M1: {
if ($pc <= 1) {
if ($pc !== 0 || phase.k === C$10) {
if ($pc === 0) {
plan = phase._0;
at = phase._1;
if (typeof plan === "object" && $isErr(plan)) return $Err(plan);
if (typeof at === "object" && $isErr(at)) return $Err(at);
}
if (($1 = $pc === 0 ? show$67(1, null, C$7.none, plan, new $V1($SOME, at), C$3.none) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
break $M1;
}
}
if ($pc <= 2) {
if ($pc !== 0 || phase.k === C$11) {
if ($pc === 0) {
wait = phase._0;
if (!(($1 = wait.$plan) !== undefined)) {
if (typeof wait === "object" && $isErr(wait)) return $Err(wait);
$1 = (($2 = wait.$plan) !== undefined ? $2 : $select(0, wait, "plan", 78));
}
$4 = (($3 = wait.$plan) !== undefined ? $3 : $select(0, wait, "plan", 79));
if (typeof $4 === "object" && $isErr($4)) return $Err($4);
}
if (($7 = $pc === 0 ? show$67(1, null, C$8.none, $1, (($5 = $4.$at) !== undefined ? $5 : $select(0, $4, "at", 80)), new $V1($SOME, (($6 = wait.$deadline) !== undefined ? $6 : $select(0, wait, "deadline", 81)))) : ($pc = 0, $v)) === $S) { $pc = 2; break $L; }
break $M1;
}
}
if ($pc !== 0 || ((phase.k === C$12 && (wait_2 = phase._0, true)) || (phase.k === C$13 && (wait_2 = phase._0, true)))) {
if ($pc === 0) {
wait_3 = wait_2;
if (!(($1 = wait_3.$plan) !== undefined)) {
if (typeof wait_3 === "object" && $isErr(wait_3)) return $Err(wait_3);
$1 = (($2 = wait_3.$plan) !== undefined ? $2 : $select(0, wait_3, "plan", 82));
}
$4 = (($3 = wait_3.$plan) !== undefined ? $3 : $select(0, wait_3, "plan", 83));
if (typeof $4 === "object" && $isErr($4)) return $Err($4);
}
if (($7 = $pc === 0 ? show$67(1, null, C$9.none, $1, (($5 = $4.$at) !== undefined ? $5 : $select(0, $4, "at", 84)), new $V1($SOME, (($6 = wait_3.$deadline) !== undefined ? $6 : $select(0, wait_3, "deadline", 85)))) : ($pc = 0, $v)) === $S) { $pc = 3; break $L; }
break $M1;
}
if (phase === C$14.none) {
break $M1;
}
throw $noMatch(phase, "match", 86);
}
return phase;
}
return $keep(1, shown$66r, $pc, [phase, plan, at, wait, wait_2, wait_3, $1, $2, $3, $4, $5, $6, $7], null);
}
function looked$65($d, $s, wait, seen, limits) {
if ($d > $D) return $deep(1, looked$65r, [wait, seen, limits]);
let $1, $2, $3, $4, $5, $6, $pc = 0;
$L: {
if (typeof wait === "object" && $isErr(wait)) return $Err(wait);
if (typeof seen === "object" && $isErr(seen)) return $Err(seen);
if (($1 = $perform($d + 1, E$4, 0, [], 87, true)) === $S) { $pc = 1; break $L; }
if (!(($2 = limits.$poll) !== undefined)) {
if (typeof limits === "object" && $isErr(limits)) return $Err(limits);
$2 = (($3 = limits.$poll) !== undefined ? $3 : $select(0, limits, "poll", 88));
}
$5 = ($4 = $2, typeof $4 === "object" && $keeps($4) && ($loans = $tokens), $4);
if (typeof $5 === "object" && $isErr($5)) return $Err($5);
return $spread([[null, wait, 90], ["seen", seen], ["look", (typeof $1 === "number" && typeof $5 === "number" && ($6 = $1 + $5) <= 9007199254740991 && $6 >= -9007199254740991 ? $6 : $.add($1, $5, 89))]]);
}
return $keep(1, looked$65r, $pc, [wait, seen, limits, $1, $2, $3, $4, $5, $6], null);
}
function looked$65r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, wait = $x[0], seen = $x[1], limits = $x[2], $1 = $x[3], $2 = $x[4], $3 = $x[5], $4 = $x[6], $5 = $x[7], $6 = $x[8];
$L: {
if ($pc === 0) {
if (typeof wait === "object" && $isErr(wait)) return $Err(wait);
if (typeof seen === "object" && $isErr(seen)) return $Err(seen);
}
if (($1 = $pc === 0 ? $perform(1, E$4, 0, [], 87, true) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
if (!(($2 = limits.$poll) !== undefined)) {
if (typeof limits === "object" && $isErr(limits)) return $Err(limits);
$2 = (($3 = limits.$poll) !== undefined ? $3 : $select(0, limits, "poll", 88));
}
$5 = ($4 = $2, typeof $4 === "object" && $keeps($4) && ($loans = $tokens), $4);
if (typeof $5 === "object" && $isErr($5)) return $Err($5);
return $spread([[null, wait, 90], ["seen", seen], ["look", (typeof $1 === "number" && typeof $5 === "number" && ($6 = $1 + $5) <= 9007199254740991 && $6 >= -9007199254740991 ? $6 : $.add($1, $5, 89))]]);
}
return $keep(1, looked$65r, $pc, [wait, seen, limits, $1, $2, $3, $4, $5, $6], null);
}
function still_busy$64($d, $s, wait) {
if ($d > $D) return $deep(1, still_busy$64r, [wait]);
let now, names, $1, $2, $3, $4, $5, $6, $pc = 0;
$L: {
if (($1 = $perform($d + 1, E$1, 1, [], 91, true)) === $S) { $pc = 1; break $L; }
now = $1;
if (!(($1 = wait.$seen) !== undefined)) {
if (typeof wait === "object" && $isErr(wait)) return $Err(wait);
$1 = (($2 = wait.$seen) !== undefined ? $2 : $select(0, wait, "seen", 92));
}
$4 = ($3 = $1, typeof $3 === "object" && $keeps($3) && ($loans = $tokens), $3);
if (typeof $4 === "object" && $isErr($4)) return $Err($4);
if ((typeof now !== "object" ? now !== $4 : $.ne(now, $4, 93))) {
if (($5 = $call($d + 1, $b.str_join, [now, ", "], 94, false)) === $S) { $pc = 2; break $L; }
names = $5;
if (($5 = new $List([], 0), typeof now !== "object" ? now !== $5 : $.ne(now, $5, 95))) {
if (($6 = $perform($d + 1, E$5, 0, [("" + "restart waits for: " + $text(names))], 96, false)) === $S) { $pc = 3; break $L; }
}
if (($5 = $perform($d + 1, E$0, 2, [], 97, true)) === $S) { $pc = 4; break $L; }
}
return now;
}
return $keep(1, still_busy$64r, $pc, [wait, now, names, $1, $2, $3, $4, $5, $6], null);
}
function still_busy$64r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, wait = $x[0], now = $x[1], names = $x[2], $1 = $x[3], $2 = $x[4], $3 = $x[5], $4 = $x[6], $5 = $x[7], $6 = $x[8];
$L: {
if ($pc <= 1) {
if (($1 = $pc === 0 ? $perform(1, E$1, 1, [], 91, true) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
}
if ($pc === 0) {
now = $1;
if (!(($1 = wait.$seen) !== undefined)) {
if (typeof wait === "object" && $isErr(wait)) return $Err(wait);
$1 = (($2 = wait.$seen) !== undefined ? $2 : $select(0, wait, "seen", 92));
}
$4 = ($3 = $1, typeof $3 === "object" && $keeps($3) && ($loans = $tokens), $3);
if (typeof $4 === "object" && $isErr($4)) return $Err($4);
}
if ($pc !== 0 || (typeof now !== "object" ? now !== $4 : $.ne(now, $4, 93))) {
if ($pc <= 2) {
if (($5 = $pc === 0 ? $call(1, $b.str_join, [now, ", "], 94, false) : ($pc = 0, $v)) === $S) { $pc = 2; break $L; }
}
if ($pc === 0) {
names = $5;
}
if ($pc <= 3) {
if ($pc !== 0 || ($5 = new $List([], 0), typeof now !== "object" ? now !== $5 : $.ne(now, $5, 95))) {
if (($6 = $pc === 0 ? $perform(1, E$5, 0, [("" + "restart waits for: " + $text(names))], 96, false) : ($pc = 0, $v)) === $S) { $pc = 3; break $L; }
}
}
if (($5 = $pc === 0 ? $perform(1, E$0, 2, [], 97, true) : ($pc = 0, $v)) === $S) { $pc = 4; break $L; }
}
return now;
}
return $keep(1, still_busy$64r, $pc, [wait, now, names, $1, $2, $3, $4, $5, $6], null);
}
function join$63($d, $s, plan, asked) {
if ($d > $D) return $deep(1, join$63r, [plan, asked]);
let $1, $2, $3, $4, $5, $6, $7, $8, $9, $pc = 0;
$L: {
if (!(($1 = plan.$reason) !== undefined)) {
if (typeof plan === "object" && $isErr(plan)) return $Err(plan);
$1 = (($2 = plan.$reason) !== undefined ? $2 : $select(0, plan, "reason", 98));
}
if (!(($3 = asked.$reason) !== undefined)) {
if (typeof asked === "object" && $isErr(asked)) return $Err(asked);
$3 = (($4 = asked.$reason) !== undefined ? $4 : $select(0, asked, "reason", 99));
}
if (($6 = contains$34($d + 1, null, $1, ($5 = $3, typeof $5 === "object" && $keeps($5) && ($loans = $tokens), $5))) === $S) { $pc = 1; break $L; }
if ($6 === true) {
return plan;
}
if ($6 === false) {
return $spread([[null, plan, 102], ["reason", ("" + $text((($7 = plan.$reason) !== undefined ? $7 : $select(0, plan, "reason", 100))) + "; " + $text(($9 = (($8 = asked.$reason) !== undefined ? $8 : $select(0, asked, "reason", 101)), typeof $9 === "object" && $keeps($9) && ($loans = $tokens), $9)))]]);
}
throw $noMatch($6, "match", 103);
}
return $keep(1, join$63r, $pc, [plan, asked, $1, $2, $3, $4, $5, $6, $7, $8, $9], null);
}
function join$63r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, plan = $x[0], asked = $x[1], $1 = $x[2], $2 = $x[3], $3 = $x[4], $4 = $x[5], $5 = $x[6], $6 = $x[7], $7 = $x[8], $8 = $x[9], $9 = $x[10];
$L: {
if ($pc === 0) {
if (!(($1 = plan.$reason) !== undefined)) {
if (typeof plan === "object" && $isErr(plan)) return $Err(plan);
$1 = (($2 = plan.$reason) !== undefined ? $2 : $select(0, plan, "reason", 98));
}
if (!(($3 = asked.$reason) !== undefined)) {
if (typeof asked === "object" && $isErr(asked)) return $Err(asked);
$3 = (($4 = asked.$reason) !== undefined ? $4 : $select(0, asked, "reason", 99));
}
}
if (($6 = $pc === 0 ? contains$34(1, null, $1, ($5 = $3, typeof $5 === "object" && $keeps($5) && ($loans = $tokens), $5)) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
if ($6 === true) {
return plan;
}
if ($6 === false) {
return $spread([[null, plan, 102], ["reason", ("" + $text((($7 = plan.$reason) !== undefined ? $7 : $select(0, plan, "reason", 100))) + "; " + $text(($9 = (($8 = asked.$reason) !== undefined ? $8 : $select(0, asked, "reason", 101)), typeof $9 === "object" && $keeps($9) && ($loans = $tokens), $9)))]]);
}
throw $noMatch($6, "match", 103);
}
return $keep(1, join$63r, $pc, [plan, asked, $1, $2, $3, $4, $5, $6, $7, $8, $9], null);
}
function contains$34($d, $s, s, part) {
if ($d > $D) return $deep(1, contains$34r, [s, part]);
let $1, $pc = 0;
$L: {
if (typeof s === "object" && $isErr(s)) return $Err(s);
if (typeof part === "object" && $isErr(part)) return $Err(part);
if (($1 = find$35($d + 1, null, s, part)) === $S) { $pc = 1; break $L; }
return (typeof $1 !== "object" ? $1 !== C$3.none : $.ne($1, C$3.none, 104));
}
return $keep(1, contains$34r, $pc, [s, part, $1], null);
}
function contains$34r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, s = $x[0], part = $x[1], $1 = $x[2];
$L: {
if ($pc === 0) {
if (typeof s === "object" && $isErr(s)) return $Err(s);
if (typeof part === "object" && $isErr(part)) return $Err(part);
}
if (($1 = $pc === 0 ? find$35(1, null, s, part) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
return (typeof $1 !== "object" ? $1 !== C$3.none : $.ne($1, C$3.none, 104));
}
return $keep(1, contains$34r, $pc, [s, part, $1], null);
}
function find$35($d, $s, s, part) {
if ($d > $D) return $deep(1, find$35r, [s, part]);
let $1, $pc = 0;
$L: {
if (typeof s === "object" && $isErr(s)) return $Err(s);
if (typeof part === "object" && $isErr(part)) return $Err(part);
if (($1 = $call($d + 1, $b.str_find, [s, part], 105, false)) === $S) { $pc = 1; break $L; }
return $1;
}
return $keep(1, find$35r, $pc, [s, part, $1], null);
}
function find$35r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, s = $x[0], part = $x[1], $1 = $x[2];
$L: {
if ($pc === 0) {
if (typeof s === "object" && $isErr(s)) return $Err(s);
if (typeof part === "object" && $isErr(part)) return $Err(part);
}
if (($1 = $pc === 0 ? $call(1, $b.str_find, [s, part], 105, false) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
return $1;
}
return $keep(1, find$35r, $pc, [s, part, $1], null);
}
function cancelled$62($d, $s, plan) {
if ($d > $D) return $deep(1, cancelled$62r, [plan]);
let $1, $2, $3, $4, $pc = 0;
$L: {
if (($1 = $perform($d + 1, E$3, 1, [], 106, true)) === $S) { $pc = 1; break $L; }
if (!(($1 = plan.$reason) !== undefined)) {
if (typeof plan === "object" && $isErr(plan)) return $Err(plan);
$1 = (($2 = plan.$reason) !== undefined ? $2 : $select(0, plan, "reason", 107));
}
if (($4 = $perform($d + 1, E$5, 0, [("" + "restart cancelled: " + $text(($3 = $1, typeof $3 === "object" && $keeps($3) && ($loans = $tokens), $3)))], 108, false)) === $S) { $pc = 2; break $L; }
if (($3 = $perform($d + 1, E$0, 3, [($2 = (($1 = plan.$reason) !== undefined ? $1 : $select(0, plan, "reason", 109)), typeof $2 === "object" && $keeps($2) && ($loans = $tokens), $2)], 110, false)) === $S) { $pc = 3; break $L; }
return C$14.none;
}
return $keep(1, cancelled$62r, $pc, [plan, $1, $2, $3, $4], null);
}
function cancelled$62r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, plan = $x[0], $1 = $x[1], $2 = $x[2], $3 = $x[3], $4 = $x[4];
$L: {
if ($pc <= 1) {
if (($1 = $pc === 0 ? $perform(1, E$3, 1, [], 106, true) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
}
if ($pc === 0) {
if (!(($1 = plan.$reason) !== undefined)) {
if (typeof plan === "object" && $isErr(plan)) return $Err(plan);
$1 = (($2 = plan.$reason) !== undefined ? $2 : $select(0, plan, "reason", 107));
}
}
if ($pc <= 2) {
if (($4 = $pc === 0 ? $perform(1, E$5, 0, [("" + "restart cancelled: " + $text(($3 = $1, typeof $3 === "object" && $keeps($3) && ($loans = $tokens), $3)))], 108, false) : ($pc = 0, $v)) === $S) { $pc = 2; break $L; }
}
if (($3 = $pc === 0 ? $perform(1, E$0, 3, [($2 = (($1 = plan.$reason) !== undefined ? $1 : $select(0, plan, "reason", 109)), typeof $2 === "object" && $keeps($2) && ($loans = $tokens), $2)], 110, false) : ($pc = 0, $v)) === $S) { $pc = 3; break $L; }
return C$14.none;
}
return $keep(1, cancelled$62r, $pc, [plan, $1, $2, $3, $4], null);
}
function restart_now$61($d, $s, wait, why) {
if ($d > $D) return $deep(1, restart_now$61r, [wait, why]);
let now, total, pausing, parts, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $pc = 0;
$L: {
if (($1 = $perform($d + 1, E$4, 0, [], 111, true)) === $S) { $pc = 1; break $L; }
now = $1;
if (typeof now === "number" && typeof ($2 = wait.$plan?.$asked) === "number" && ($3 = now - $2) <= 9007199254740991 && $3 >= -9007199254740991) {
$1 = $3;
} else {
if (typeof wait === "object" && $isErr(wait)) return $Err(wait);
$5 = (($4 = wait.$plan) !== undefined ? $4 : $select(0, wait, "plan", 112));
if (typeof $5 === "object" && $isErr($5)) return $Err($5);
$8 = ($7 = (($6 = $5.$asked) !== undefined ? $6 : $select(0, $5, "asked", 113)), typeof $7 === "object" && $keeps($7) && ($loans = $tokens), $7);
if (typeof $8 === "object" && $isErr($8)) return $Err($8);
$1 = $.sub(now, $8, 114);
}
if (($9 = span$68($d + 1, null, $1)) === $S) { $pc = 2; break $L; }
if (typeof now === "number" && typeof ($11 = wait.$since) === "number" && ($12 = now - $11) <= 9007199254740991 && $12 >= -9007199254740991) {
$10 = $12;
} else {
$15 = ($14 = (($13 = wait.$since) !== undefined ? $13 : $select(0, wait, "since", 115)), typeof $14 === "object" && $keeps($14) && ($loans = $tokens), $14);
if (typeof $15 === "object" && $isErr($15)) return $Err($15);
$10 = $.sub(now, $15, 116);
}
if (($16 = span$68($d + 1, null, $10)) === $S) { $pc = 3; break $L; }
$17 = new $T2($9, $16);
if (!($17 instanceof $T2)) throw $noMatch($17, "let", 117);
total = $17._0;
pausing = $17._1;
$2 = (($1 = wait.$plan) !== undefined ? $1 : $select(0, wait, "plan", 118));
if (typeof $2 === "object" && $isErr($2)) return $Err($2);
$5 = ($4 = (($3 = $2.$waited) !== undefined ? $3 : $select(0, $2, "waited", 119)), typeof $4 === "object" && $keeps($4) && ($loans = $tokens), $4);
if (typeof pausing === "object" && $isErr(pausing)) return $Err(pausing);
if (($6 = $call($d + 1, $b.str_join, [$join([$5, 119, ("" + $text(pausing) + " pausing"), -1], 120), ", "], 121, false)) === $S) { $pc = 4; break $L; }
parts = $6;
if (typeof why === "object" && $isErr(why)) return $Err(why);
if (typeof total === "object" && $isErr(total)) return $Err(total);
$2 = (($1 = wait.$plan) !== undefined ? $1 : $select(0, wait, "plan", 122));
if (typeof $2 === "object" && $isErr($2)) return $Err($2);
if (($5 = $perform($d + 1, E$5, 0, [("" + $text(why) + "; restarting (waited " + $text(total) + ": " + $text(parts) + "): " + $text(($4 = (($3 = $2.$reason) !== undefined ? $3 : $select(0, $2, "reason", 123)), typeof $4 === "object" && $keeps($4) && ($loans = $tokens), $4)))], 124, false)) === $S) { $pc = 5; break $L; }
$2 = (($1 = wait.$plan) !== undefined ? $1 : $select(0, wait, "plan", 125));
if (typeof $2 === "object" && $isErr($2)) return $Err($2);
if (($5 = $perform($d + 1, E$0, 4, [($4 = (($3 = $2.$reason) !== undefined ? $3 : $select(0, $2, "reason", 126)), typeof $4 === "object" && $keeps($4) && ($loans = $tokens), $4)], 127, false)) === $S) { $pc = 6; break $L; }
return C$14.none;
}
return $keep(1, restart_now$61r, $pc, [wait, why, now, total, pausing, parts, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17], null);
}
function restart_now$61r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, wait = $x[0], why = $x[1], now = $x[2], total = $x[3], pausing = $x[4], parts = $x[5], $1 = $x[6], $2 = $x[7], $3 = $x[8], $4 = $x[9], $5 = $x[10], $6 = $x[11], $7 = $x[12], $8 = $x[13], $9 = $x[14], $10 = $x[15], $11 = $x[16], $12 = $x[17], $13 = $x[18], $14 = $x[19], $15 = $x[20], $16 = $x[21], $17 = $x[22];
$L: {
if ($pc <= 1) {
if (($1 = $pc === 0 ? $perform(1, E$4, 0, [], 111, true) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
}
if ($pc === 0) {
now = $1;
if (typeof now === "number" && typeof ($2 = wait.$plan?.$asked) === "number" && ($3 = now - $2) <= 9007199254740991 && $3 >= -9007199254740991) {
$1 = $3;
} else {
if (typeof wait === "object" && $isErr(wait)) return $Err(wait);
$5 = (($4 = wait.$plan) !== undefined ? $4 : $select(0, wait, "plan", 112));
if (typeof $5 === "object" && $isErr($5)) return $Err($5);
$8 = ($7 = (($6 = $5.$asked) !== undefined ? $6 : $select(0, $5, "asked", 113)), typeof $7 === "object" && $keeps($7) && ($loans = $tokens), $7);
if (typeof $8 === "object" && $isErr($8)) return $Err($8);
$1 = $.sub(now, $8, 114);
}
}
if ($pc <= 2) {
if (($9 = $pc === 0 ? span$68(1, null, $1) : ($pc = 0, $v)) === $S) { $pc = 2; break $L; }
}
if ($pc === 0) {
if (typeof now === "number" && typeof ($11 = wait.$since) === "number" && ($12 = now - $11) <= 9007199254740991 && $12 >= -9007199254740991) {
$10 = $12;
} else {
$15 = ($14 = (($13 = wait.$since) !== undefined ? $13 : $select(0, wait, "since", 115)), typeof $14 === "object" && $keeps($14) && ($loans = $tokens), $14);
if (typeof $15 === "object" && $isErr($15)) return $Err($15);
$10 = $.sub(now, $15, 116);
}
}
if ($pc <= 3) {
if (($16 = $pc === 0 ? span$68(1, null, $10) : ($pc = 0, $v)) === $S) { $pc = 3; break $L; }
}
if ($pc === 0) {
$17 = new $T2($9, $16);
if (!($17 instanceof $T2)) throw $noMatch($17, "let", 117);
total = $17._0;
pausing = $17._1;
$2 = (($1 = wait.$plan) !== undefined ? $1 : $select(0, wait, "plan", 118));
if (typeof $2 === "object" && $isErr($2)) return $Err($2);
$5 = ($4 = (($3 = $2.$waited) !== undefined ? $3 : $select(0, $2, "waited", 119)), typeof $4 === "object" && $keeps($4) && ($loans = $tokens), $4);
if (typeof pausing === "object" && $isErr(pausing)) return $Err(pausing);
}
if ($pc <= 4) {
if (($6 = $pc === 0 ? $call(1, $b.str_join, [$join([$5, 119, ("" + $text(pausing) + " pausing"), -1], 120), ", "], 121, false) : ($pc = 0, $v)) === $S) { $pc = 4; break $L; }
}
if ($pc === 0) {
parts = $6;
if (typeof why === "object" && $isErr(why)) return $Err(why);
if (typeof total === "object" && $isErr(total)) return $Err(total);
$2 = (($1 = wait.$plan) !== undefined ? $1 : $select(0, wait, "plan", 122));
if (typeof $2 === "object" && $isErr($2)) return $Err($2);
}
if ($pc <= 5) {
if (($5 = $pc === 0 ? $perform(1, E$5, 0, [("" + $text(why) + "; restarting (waited " + $text(total) + ": " + $text(parts) + "): " + $text(($4 = (($3 = $2.$reason) !== undefined ? $3 : $select(0, $2, "reason", 123)), typeof $4 === "object" && $keeps($4) && ($loans = $tokens), $4)))], 124, false) : ($pc = 0, $v)) === $S) { $pc = 5; break $L; }
}
if ($pc === 0) {
$2 = (($1 = wait.$plan) !== undefined ? $1 : $select(0, wait, "plan", 125));
if (typeof $2 === "object" && $isErr($2)) return $Err($2);
}
if (($5 = $pc === 0 ? $perform(1, E$0, 4, [($4 = (($3 = $2.$reason) !== undefined ? $3 : $select(0, $2, "reason", 126)), typeof $4 === "object" && $keeps($4) && ($loans = $tokens), $4)], 127, false) : ($pc = 0, $v)) === $S) { $pc = 6; break $L; }
return C$14.none;
}
return $keep(1, restart_now$61r, $pc, [wait, why, now, total, pausing, parts, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17], null);
}
function pause$60($d, $s, plan, limits) {
if ($d > $D) return $deep(1, pause$60r, [plan, limits]);
let wait, phase, running, names, $1, $2, $3, $4, $pc = 0;
$L: {
if (($1 = $perform($d + 1, E$3, 1, [], 128, true)) === $S) { $pc = 1; break $L; }
if (typeof plan === "object" && $isErr(plan)) return $Err(plan);
if (!(($1 = limits.$pause) !== undefined)) {
if (typeof limits === "object" && $isErr(limits)) return $Err(limits);
$1 = (($2 = limits.$pause) !== undefined ? $2 : $select(0, limits, "pause", 129));
}
if (($4 = wait_for$53($d + 1, null, plan, ($3 = $1, typeof $3 === "object" && $keeps($3) && ($loans = $tokens), $3))) === $S) { $pc = 2; break $L; }
wait = $4;
if (($1 = shown$66($d + 1, null, new $V1(C$12, wait))) === $S) { $pc = 3; break $L; }
phase = $1;
if (($1 = $perform($d + 1, E$2, 0, [], 130, true)) === $S) { $pc = 4; break $L; }
if (($1 = $perform($d + 1, E$1, 1, [], 131, true)) === $S) { $pc = 5; break $L; }
running = $1;
if (($1 = new $List([], 0), typeof running !== "object" ? running === $1 : $.eq(running, $1, 132))) {
return ($2 = restart_now$61($d + 1, null, wait, "nothing runs")) === $S ? $tail() : $2;
}
if (($2 = $call($d + 1, $b.str_join, [running, ", "], 133, false)) === $S) { $pc = 6; break $L; }
names = $2;
if (($3 = $perform($d + 1, E$5, 0, [("" + "restart pausing " + $text(names) + ": " + $text((($2 = plan.$reason) !== undefined ? $2 : $select(0, plan, "reason", 134))))], 135, false)) === $S) { $pc = 7; break $L; }
if (($2 = $perform($d + 1, E$0, 2, [], 136, true)) === $S) { $pc = 8; break $L; }
return phase;
}
return $keep(1, pause$60r, $pc, [plan, limits, wait, phase, running, names, $1, $2, $3, $4], null);
}
function pause$60r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, plan = $x[0], limits = $x[1], wait = $x[2], phase = $x[3], running = $x[4], names = $x[5], $1 = $x[6], $2 = $x[7], $3 = $x[8], $4 = $x[9];
$L: {
if ($pc <= 1) {
if (($1 = $pc === 0 ? $perform(1, E$3, 1, [], 128, true) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
}
if ($pc === 0) {
if (typeof plan === "object" && $isErr(plan)) return $Err(plan);
if (!(($1 = limits.$pause) !== undefined)) {
if (typeof limits === "object" && $isErr(limits)) return $Err(limits);
$1 = (($2 = limits.$pause) !== undefined ? $2 : $select(0, limits, "pause", 129));
}
}
if ($pc <= 2) {
if (($4 = $pc === 0 ? wait_for$53(1, null, plan, ($3 = $1, typeof $3 === "object" && $keeps($3) && ($loans = $tokens), $3)) : ($pc = 0, $v)) === $S) { $pc = 2; break $L; }
}
if ($pc === 0) {
wait = $4;
}
if ($pc <= 3) {
if (($1 = $pc === 0 ? shown$66(1, null, new $V1(C$12, wait)) : ($pc = 0, $v)) === $S) { $pc = 3; break $L; }
}
if ($pc === 0) {
phase = $1;
}
if ($pc <= 4) {
if (($1 = $pc === 0 ? $perform(1, E$2, 0, [], 130, true) : ($pc = 0, $v)) === $S) { $pc = 4; break $L; }
}
if ($pc <= 5) {
if (($1 = $pc === 0 ? $perform(1, E$1, 1, [], 131, true) : ($pc = 0, $v)) === $S) { $pc = 5; break $L; }
}
if ($pc === 0) {
running = $1;
if (($1 = new $List([], 0), typeof running !== "object" ? running === $1 : $.eq(running, $1, 132))) {
return ($2 = restart_now$61(1, null, wait, "nothing runs")) === $S ? $tail() : $2;
}
}
if ($pc <= 6) {
if (($2 = $pc === 0 ? $call(1, $b.str_join, [running, ", "], 133, false) : ($pc = 0, $v)) === $S) { $pc = 6; break $L; }
}
if ($pc === 0) {
names = $2;
}
if ($pc <= 7) {
if (($3 = $pc === 0 ? $perform(1, E$5, 0, [("" + "restart pausing " + $text(names) + ": " + $text((($2 = plan.$reason) !== undefined ? $2 : $select(0, plan, "reason", 134))))], 135, false) : ($pc = 0, $v)) === $S) { $pc = 7; break $L; }
}
if (($2 = $pc === 0 ? $perform(1, E$0, 2, [], 136, true) : ($pc = 0, $v)) === $S) { $pc = 8; break $L; }
return phase;
}
return $keep(1, pause$60r, $pc, [plan, limits, wait, phase, running, names, $1, $2, $3, $4], null);
}
function quiet_over$59($d, $s, wait, how, limits) {
if ($d > $D) return $deep(1, quiet_over$59r, [wait, how, limits]);
let took, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $pc = 0;
$L: {
if (($1 = $perform($d + 1, E$4, 0, [], 137, true)) === $S) { $pc = 1; break $L; }
if (!(($2 = wait.$since) !== undefined)) {
if (typeof wait === "object" && $isErr(wait)) return $Err(wait);
$2 = (($3 = wait.$since) !== undefined ? $3 : $select(0, wait, "since", 138));
}
$5 = ($4 = $2, typeof $4 === "object" && $keeps($4) && ($loans = $tokens), $4);
if (typeof $5 === "object" && $isErr($5)) return $Err($5);
if (($7 = span$68($d + 1, null, (typeof $1 === "number" && typeof $5 === "number" && ($6 = $1 - $5) <= 9007199254740991 && $6 >= -9007199254740991 ? $6 : $.sub($1, $5, 139)))) === $S) { $pc = 2; break $L; }
took = $7;
$8 = ($2 = (($1 = wait.$plan) !== undefined ? $1 : $select(0, wait, "plan", 140)), typeof $2 === "object" && $keeps($2) && ($loans = $tokens), $2);
$4 = (($3 = wait.$plan) !== undefined ? $3 : $select(0, wait, "plan", 141));
if (typeof $4 === "object" && $isErr($4)) return $Err($4);
$7 = ($6 = (($5 = $4.$waited) !== undefined ? $5 : $select(0, $4, "waited", 142)), typeof $6 === "object" && $keeps($6) && ($loans = $tokens), $6);
if (typeof how === "object" && $isErr(how)) return $Err(how);
$9 = $spread([[null, $8, 140], ["waited", $join([$7, 142, ("" + $text(took) + " for a quiet moment" + $text(how)), -1], 143)]]);
if (typeof limits === "object" && $isErr(limits)) return $Err(limits);
return ($10 = pause$60($d + 1, null, $9, limits)) === $S ? $tail() : $10;
}
return $keep(1, quiet_over$59r, $pc, [wait, how, limits, took, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10], null);
}
function quiet_over$59r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, wait = $x[0], how = $x[1], limits = $x[2], took = $x[3], $1 = $x[4], $2 = $x[5], $3 = $x[6], $4 = $x[7], $5 = $x[8], $6 = $x[9], $7 = $x[10], $8 = $x[11], $9 = $x[12], $10 = $x[13];
$L: {
if ($pc <= 1) {
if (($1 = $pc === 0 ? $perform(1, E$4, 0, [], 137, true) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
}
if ($pc === 0) {
if (!(($2 = wait.$since) !== undefined)) {
if (typeof wait === "object" && $isErr(wait)) return $Err(wait);
$2 = (($3 = wait.$since) !== undefined ? $3 : $select(0, wait, "since", 138));
}
$5 = ($4 = $2, typeof $4 === "object" && $keeps($4) && ($loans = $tokens), $4);
if (typeof $5 === "object" && $isErr($5)) return $Err($5);
}
if (($7 = $pc === 0 ? span$68(1, null, (typeof $1 === "number" && typeof $5 === "number" && ($6 = $1 - $5) <= 9007199254740991 && $6 >= -9007199254740991 ? $6 : $.sub($1, $5, 139))) : ($pc = 0, $v)) === $S) { $pc = 2; break $L; }
took = $7;
$8 = ($2 = (($1 = wait.$plan) !== undefined ? $1 : $select(0, wait, "plan", 140)), typeof $2 === "object" && $keeps($2) && ($loans = $tokens), $2);
$4 = (($3 = wait.$plan) !== undefined ? $3 : $select(0, wait, "plan", 141));
if (typeof $4 === "object" && $isErr($4)) return $Err($4);
$7 = ($6 = (($5 = $4.$waited) !== undefined ? $5 : $select(0, $4, "waited", 142)), typeof $6 === "object" && $keeps($6) && ($loans = $tokens), $6);
if (typeof how === "object" && $isErr(how)) return $Err(how);
$9 = $spread([[null, $8, 140], ["waited", $join([$7, 142, ("" + $text(took) + " for a quiet moment" + $text(how)), -1], 143)]]);
if (typeof limits === "object" && $isErr(limits)) return $Err(limits);
return ($10 = pause$60(1, null, $9, limits)) === $S ? $tail() : $10;
}
return $keep(1, quiet_over$59r, $pc, [wait, how, limits, took, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10], null);
}
function wait_for_quiet$58($d, $s, plan, limits) {
if ($d > $D) return $deep(1, wait_for_quiet$58r, [plan, limits]);
let running, phase, longest, names, $1, $2, $3, $4, $5, $6, $pc = 0;
$L: {
if (($1 = $perform($d + 1, E$1, 0, [], 144, true)) === $S) { $pc = 1; break $L; }
running = $1;
if (($1 = new $List([], 0), typeof running !== "object" ? running === $1 : $.eq(running, $1, 145))) {
if (typeof plan === "object" && $isErr(plan)) return $Err(plan);
if (typeof limits === "object" && $isErr(limits)) return $Err(limits);
return ($2 = pause$60($d + 1, null, plan, limits)) === $S ? $tail() : $2;
}
if (typeof plan === "object" && $isErr(plan)) return $Err(plan);
if (!(($2 = limits.$quiet) !== undefined)) {
if (typeof limits === "object" && $isErr(limits)) return $Err(limits);
$2 = (($3 = limits.$quiet) !== undefined ? $3 : $select(0, limits, "quiet", 146));
}
if (($5 = wait_for$53($d + 1, null, plan, ($4 = $2, typeof $4 === "object" && $keeps($4) && ($loans = $tokens), $4))) === $S) { $pc = 2; break $L; }
if (($6 = shown$66($d + 1, null, new $V1(C$11, $5))) === $S) { $pc = 3; break $L; }
phase = $6;
if (($4 = span$68($d + 1, null, ($3 = (($2 = limits.$quiet) !== undefined ? $2 : $select(0, limits, "quiet", 147)), typeof $3 === "object" && $keeps($3) && ($loans = $tokens), $3))) === $S) { $pc = 4; break $L; }
if (($5 = $call($d + 1, $b.str_join, [running, ", "], 148, false)) === $S) { $pc = 5; break $L; }
$6 = new $T2($4, $5);
if (!($6 instanceof $T2)) throw $noMatch($6, "let", 149);
longest = $6._0;
names = $6._1;
if (typeof longest === "object" && $isErr(longest)) return $Err(longest);
if (typeof names === "object" && $isErr(names)) return $Err(names);
if (($3 = $perform($d + 1, E$5, 0, [("" + "restart waits for a quiet moment (at most " + $text(longest) + "; now: " + $text(names) + "): " + $text((($2 = plan.$reason) !== undefined ? $2 : $select(0, plan, "reason", 150))))], 151, false)) === $S) { $pc = 6; break $L; }
if (($2 = $perform($d + 1, E$0, 2, [], 152, true)) === $S) { $pc = 7; break $L; }
return phase;
}
return $keep(1, wait_for_quiet$58r, $pc, [plan, limits, running, phase, longest, names, $1, $2, $3, $4, $5, $6], null);
}
function wait_for_quiet$58r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, plan = $x[0], limits = $x[1], running = $x[2], phase = $x[3], longest = $x[4], names = $x[5], $1 = $x[6], $2 = $x[7], $3 = $x[8], $4 = $x[9], $5 = $x[10], $6 = $x[11];
$L: {
if ($pc <= 1) {
if (($1 = $pc === 0 ? $perform(1, E$1, 0, [], 144, true) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
}
if ($pc === 0) {
running = $1;
if (($1 = new $List([], 0), typeof running !== "object" ? running === $1 : $.eq(running, $1, 145))) {
if (typeof plan === "object" && $isErr(plan)) return $Err(plan);
if (typeof limits === "object" && $isErr(limits)) return $Err(limits);
return ($2 = pause$60(1, null, plan, limits)) === $S ? $tail() : $2;
}
if (typeof plan === "object" && $isErr(plan)) return $Err(plan);
if (!(($2 = limits.$quiet) !== undefined)) {
if (typeof limits === "object" && $isErr(limits)) return $Err(limits);
$2 = (($3 = limits.$quiet) !== undefined ? $3 : $select(0, limits, "quiet", 146));
}
}
if ($pc <= 2) {
if (($5 = $pc === 0 ? wait_for$53(1, null, plan, ($4 = $2, typeof $4 === "object" && $keeps($4) && ($loans = $tokens), $4)) : ($pc = 0, $v)) === $S) { $pc = 2; break $L; }
}
if ($pc <= 3) {
if (($6 = $pc === 0 ? shown$66(1, null, new $V1(C$11, $5)) : ($pc = 0, $v)) === $S) { $pc = 3; break $L; }
}
if ($pc === 0) {
phase = $6;
}
if ($pc <= 4) {
if (($4 = $pc === 0 ? span$68(1, null, ($3 = (($2 = limits.$quiet) !== undefined ? $2 : $select(0, limits, "quiet", 147)), typeof $3 === "object" && $keeps($3) && ($loans = $tokens), $3)) : ($pc = 0, $v)) === $S) { $pc = 4; break $L; }
}
if ($pc <= 5) {
if (($5 = $pc === 0 ? $call(1, $b.str_join, [running, ", "], 148, false) : ($pc = 0, $v)) === $S) { $pc = 5; break $L; }
}
if ($pc === 0) {
$6 = new $T2($4, $5);
if (!($6 instanceof $T2)) throw $noMatch($6, "let", 149);
longest = $6._0;
names = $6._1;
if (typeof longest === "object" && $isErr(longest)) return $Err(longest);
if (typeof names === "object" && $isErr(names)) return $Err(names);
}
if ($pc <= 6) {
if (($3 = $pc === 0 ? $perform(1, E$5, 0, [("" + "restart waits for a quiet moment (at most " + $text(longest) + "; now: " + $text(names) + "): " + $text((($2 = plan.$reason) !== undefined ? $2 : $select(0, plan, "reason", 150))))], 151, false) : ($pc = 0, $v)) === $S) { $pc = 6; break $L; }
}
if (($2 = $pc === 0 ? $perform(1, E$0, 2, [], 152, true) : ($pc = 0, $v)) === $S) { $pc = 7; break $L; }
return phase;
}
return $keep(1, wait_for_quiet$58r, $pc, [plan, limits, running, phase, longest, names, $1, $2, $3, $4, $5, $6], null);
}
function time_came$57($d, $s, plan, at, limits) {
if ($d > $D) return $deep(1, time_came$57r, [plan, at, limits]);
let date, $1, $2, $pc = 0;
$L: {
if (typeof at === "object" && $isErr(at)) return $Err(at);
if (($1 = $perform($d + 1, E$4, 1, [at], 153, false)) === $S) { $pc = 1; break $L; }
date = $1;
if (typeof plan === "object" && $isErr(plan)) return $Err(plan);
$1 = $spread([[null, plan, 154], ["at", new $V1($SOME, at)], ["waited", new $List([("" + "scheduled for " + $text(date))], 0)]]);
if (typeof limits === "object" && $isErr(limits)) return $Err(limits);
return ($2 = pause$60($d + 1, null, $1, limits)) === $S ? $tail() : $2;
}
return $keep(1, time_came$57r, $pc, [plan, at, limits, date, $1, $2], null);
}
function time_came$57r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, plan = $x[0], at = $x[1], limits = $x[2], date = $x[3], $1 = $x[4], $2 = $x[5];
$L: {
if ($pc === 0) {
if (typeof at === "object" && $isErr(at)) return $Err(at);
}
if (($1 = $pc === 0 ? $perform(1, E$4, 1, [at], 153, false) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
date = $1;
if (typeof plan === "object" && $isErr(plan)) return $Err(plan);
$1 = $spread([[null, plan, 154], ["at", new $V1($SOME, at)], ["waited", new $List([("" + "scheduled for " + $text(date))], 0)]]);
if (typeof limits === "object" && $isErr(limits)) return $Err(limits);
return ($2 = pause$60(1, null, $1, limits)) === $S ? $tail() : $2;
}
return $keep(1, time_came$57r, $pc, [plan, at, limits, date, $1, $2], null);
}
function keep_schedule$56($d, $s, plan, at) {
if ($d > $D) return $deep(1, keep_schedule$56r, [plan, at]);
let $1, $2, $3, $pc = 0;
$L: {
if (!(($1 = plan.$reason) !== undefined)) {
if (typeof plan === "object" && $isErr(plan)) return $Err(plan);
$1 = (($2 = plan.$reason) !== undefined ? $2 : $select(0, plan, "reason", 155));
}
if (typeof at === "object" && $isErr(at)) return $Err(at);
if (($3 = $perform($d + 1, E$3, 0, [$1, at], 156, false)) === $S) { $pc = 1; break $L; }
return ($1 = shown$66($d + 1, null, new $V2(C$10, plan, at))) === $S ? $tail() : $1;
}
return $keep(1, keep_schedule$56r, $pc, [plan, at, $1, $2, $3], null);
}
function keep_schedule$56r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, plan = $x[0], at = $x[1], $1 = $x[2], $2 = $x[3], $3 = $x[4];
$L: {
if ($pc === 0) {
if (!(($1 = plan.$reason) !== undefined)) {
if (typeof plan === "object" && $isErr(plan)) return $Err(plan);
$1 = (($2 = plan.$reason) !== undefined ? $2 : $select(0, plan, "reason", 155));
}
if (typeof at === "object" && $isErr(at)) return $Err(at);
}
if (($3 = $pc === 0 ? $perform(1, E$3, 0, [$1, at], 156, false) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
return ($1 = shown$66(1, null, new $V2(C$10, plan, at))) === $S ? $tail() : $1;
}
return $keep(1, keep_schedule$56r, $pc, [plan, at, $1, $2, $3], null);
}
function schedule$55($d, $s, plan, at) {
if ($d > $D) return $deep(1, schedule$55r, [plan, at]);
let phase, date, $1, $2, $pc = 0;
$L: {
if (typeof plan === "object" && $isErr(plan)) return $Err(plan);
if (typeof at === "object" && $isErr(at)) return $Err(at);
if (($1 = keep_schedule$56($d + 1, null, plan, at)) === $S) { $pc = 1; break $L; }
phase = $1;
if (($1 = $perform($d + 1, E$4, 1, [at], 157, false)) === $S) { $pc = 2; break $L; }
date = $1;
if (($2 = $perform($d + 1, E$5, 0, [("" + "restart scheduled for " + $text(date) + ": " + $text((($1 = plan.$reason) !== undefined ? $1 : $select(0, plan, "reason", 158))))], 159, false)) === $S) { $pc = 3; break $L; }
if (($1 = $perform($d + 1, E$0, 2, [], 160, true)) === $S) { $pc = 4; break $L; }
return phase;
}
return $keep(1, schedule$55r, $pc, [plan, at, phase, date, $1, $2], null);
}
function schedule$55r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, plan = $x[0], at = $x[1], phase = $x[2], date = $x[3], $1 = $x[4], $2 = $x[5];
$L: {
if ($pc === 0) {
if (typeof plan === "object" && $isErr(plan)) return $Err(plan);
if (typeof at === "object" && $isErr(at)) return $Err(at);
}
if ($pc <= 1) {
if (($1 = $pc === 0 ? keep_schedule$56(1, null, plan, at) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
}
if ($pc === 0) {
phase = $1;
}
if ($pc <= 2) {
if (($1 = $pc === 0 ? $perform(1, E$4, 1, [at], 157, false) : ($pc = 0, $v)) === $S) { $pc = 2; break $L; }
}
if ($pc === 0) {
date = $1;
}
if ($pc <= 3) {
if (($2 = $pc === 0 ? $perform(1, E$5, 0, [("" + "restart scheduled for " + $text(date) + ": " + $text((($1 = plan.$reason) !== undefined ? $1 : $select(0, plan, "reason", 158))))], 159, false) : ($pc = 0, $v)) === $S) { $pc = 3; break $L; }
}
if (($1 = $pc === 0 ? $perform(1, E$0, 2, [], 160, true) : ($pc = 0, $v)) === $S) { $pc = 4; break $L; }
return phase;
}
return $keep(1, schedule$55r, $pc, [plan, at, phase, date, $1, $2], null);
}
function begin$54($d, $s, asked, limits) {
if ($d > $D) return $deep(1, begin$54r, [asked, limits]);
let plan, at, $1, $2, $3, $4, $pc = 0;
$L: {
if (!(($1 = asked.$reason) !== undefined)) {
if (typeof asked === "object" && $isErr(asked)) return $Err(asked);
$1 = (($2 = asked.$reason) !== undefined ? $2 : $select(0, asked, "reason", 161));
}
if (($3 = $perform($d + 1, E$4, 0, [], 162, true)) === $S) { $pc = 1; break $L; }
$4 = new $List([], 0);
plan = new R$1($3, C$3.none, $1, $4, 0);
if (asked.$at !== undefined && asked.$at.k === $SOME) {
at = asked.$at._0;
if (typeof at === "object" && $isErr(at)) return $Err(at);
return ($1 = schedule$55($d + 1, null, plan, at)) === $S ? $tail() : $1;
}
if (asked.$when_quiet !== undefined && asked.$when_quiet === true) {
if (typeof limits === "object" && $isErr(limits)) return $Err(limits);
return ($1 = wait_for_quiet$58($d + 1, null, plan, limits)) === $S ? $tail() : $1;
}
if (typeof limits === "object" && $isErr(limits)) return $Err(limits);
return ($1 = pause$60($d + 1, null, plan, limits)) === $S ? $tail() : $1;
}
return $keep(1, begin$54r, $pc, [asked, limits, plan, at, $1, $2, $3, $4], null);
}
function begin$54r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, asked = $x[0], limits = $x[1], plan = $x[2], at = $x[3], $1 = $x[4], $2 = $x[5], $3 = $x[6], $4 = $x[7];
$L: {
if ($pc === 0) {
if (!(($1 = asked.$reason) !== undefined)) {
if (typeof asked === "object" && $isErr(asked)) return $Err(asked);
$1 = (($2 = asked.$reason) !== undefined ? $2 : $select(0, asked, "reason", 161));
}
}
if (($3 = $pc === 0 ? $perform(1, E$4, 0, [], 162, true) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
$4 = new $List([], 0);
plan = new R$1($3, C$3.none, $1, $4, 0);
if (asked.$at !== undefined && asked.$at.k === $SOME) {
at = asked.$at._0;
if (typeof at === "object" && $isErr(at)) return $Err(at);
return ($1 = schedule$55(1, null, plan, at)) === $S ? $tail() : $1;
}
if (asked.$when_quiet !== undefined && asked.$when_quiet === true) {
if (typeof limits === "object" && $isErr(limits)) return $Err(limits);
return ($1 = wait_for_quiet$58(1, null, plan, limits)) === $S ? $tail() : $1;
}
if (typeof limits === "object" && $isErr(limits)) return $Err(limits);
return ($1 = pause$60(1, null, plan, limits)) === $S ? $tail() : $1;
}
return $keep(1, begin$54r, $pc, [asked, limits, plan, at, $1, $2, $3, $4], null);
}
function wait_for$53($d, $s, plan, most) {
if ($d > $D) return $deep(1, wait_for$53r, [plan, most]);
let now, $1, $2, $3, $4, $5, $pc = 0;
$L: {
if (($1 = $perform($d + 1, E$4, 0, [], 163, true)) === $S) { $pc = 1; break $L; }
now = $1;
if (typeof plan === "object" && $isErr(plan)) return $Err(plan);
$3 = new $List([], 0);
if (typeof now === "number" && typeof most === "number" && ($2 = now + most) <= 9007199254740991 && $2 >= -9007199254740991) {
$1 = $2;
} else {
if (typeof most === "object" && $isErr(most)) return $Err(most);
$1 = $.add(now, most, 164);
}
$5 = (typeof now === "number" && typeof most === "number" && ($4 = now + most) <= 9007199254740991 && $4 >= -9007199254740991 ? $4 : $.add(now, most, 165));
return new R$2($5, now, plan, $3, now, $1, 0);
}
return $keep(1, wait_for$53r, $pc, [plan, most, now, $1, $2, $3, $4, $5], null);
}
function wait_for$53r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, plan = $x[0], most = $x[1], now = $x[2], $1 = $x[3], $2 = $x[4], $3 = $x[5], $4 = $x[6], $5 = $x[7];
$L: {
if (($1 = $pc === 0 ? $perform(1, E$4, 0, [], 163, true) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
now = $1;
if (typeof plan === "object" && $isErr(plan)) return $Err(plan);
$3 = new $List([], 0);
if (typeof now === "number" && typeof most === "number" && ($2 = now + most) <= 9007199254740991 && $2 >= -9007199254740991) {
$1 = $2;
} else {
if (typeof most === "object" && $isErr(most)) return $Err(most);
$1 = $.add(now, most, 164);
}
$5 = (typeof now === "number" && typeof most === "number" && ($4 = now + most) <= 9007199254740991 && $4 >= -9007199254740991 ? $4 : $.add(now, most, 165));
return new R$2($5, now, plan, $3, now, $1, 0);
}
return $keep(1, wait_for$53r, $pc, [plan, most, now, $1, $2, $3, $4, $5], null);
}
P = {
metered: false,
artifact: "ef221b66e306e4fdce43db16ab40a500f0628171d00dc944aad7023572d0cb1c",
effects: ["Clock", "Helmd", "Log", "Pending", "Runs", "Schedule", "Threads", "Wait"],
entries: {
"wait_for": { f: wait_for$53f, params: [["plan", "Plan"], ["most", "Int"]], needs: ["Clock"] },
"begin": { f: begin$54f, params: [["asked", "Asked"], ["limits", "Limits"]], needs: ["Clock", "Helmd", "Log", "Runs", "Schedule", "Threads"] },
"schedule": { f: schedule$55f, params: [["plan", "Plan"], ["at", "Int"]], needs: ["Clock", "Helmd", "Log", "Schedule"] },
"keep_schedule": { f: keep_schedule$56f, params: [["plan", "Plan"], ["at", "Int"]], needs: ["Helmd", "Schedule"] },
"time_came": { f: time_came$57f, params: [["plan", "Plan"], ["at", "Int"], ["limits", "Limits"]], needs: ["Clock", "Helmd", "Log", "Runs", "Schedule", "Threads"] },
"wait_for_quiet": { f: wait_for_quiet$58f, params: [["plan", "Plan"], ["limits", "Limits"]], needs: ["Clock", "Helmd", "Log", "Runs", "Schedule", "Threads"] },
"quiet_over": { f: quiet_over$59f, params: [["wait", "Wait"], ["how", "String"], ["limits", "Limits"]], needs: ["Clock", "Helmd", "Log", "Runs", "Schedule", "Threads"] },
"pause": { f: pause$60f, params: [["plan", "Plan"], ["limits", "Limits"]], needs: ["Clock", "Helmd", "Log", "Runs", "Schedule", "Threads"] },
"restart_now": { f: restart_now$61f, params: [["wait", "Wait"], ["why", "String"]], needs: ["Clock", "Helmd", "Log"] },
"cancelled": { f: cancelled$62f, params: [["plan", "Plan"]], needs: ["Helmd", "Log", "Schedule"] },
"join": { f: join$63f, params: [["plan", "Plan"], ["asked", "Asked"]], needs: [] },
"still_busy": { f: still_busy$64f, params: [["wait", "Wait"]], needs: ["Helmd", "Log", "Runs"] },
"looked": { f: looked$65f, params: [["wait", "Wait"], ["seen", ["List", "String"]], ["limits", "Limits"]], needs: ["Clock"] },
"shown": { f: shown$66f, params: [["phase", "Phase"]], needs: ["Helmd"] },
"show": { f: show$67f, params: [["step", "Step"], ["plan", "Plan"], ["at", ["Option", "Int"]], ["deadline", ["Option", "Int"]]], needs: ["Helmd"] },
"span": { f: span$68f, params: [["ms", "Int"]], needs: [] },
"two": { f: two$69f, params: [["big", "Int"], ["unit", "String"], ["small", "Int"], ["smaller", "String"]], needs: [] },
"restart": { f: restart$70f, params: [["limits", "Limits"], ["asked", "Asked"]], needs: ["Clock", "Helmd", "Log", "Runs", "Schedule", "Threads"] }
},
types: {
"Limits": { params: [], alias: { record: [["quiet", "Int"], ["pause", "Int"], ["stop", "Int"], ["poll", "Int"]] } },
"Asked": { params: [], alias: { record: [["reason", "String"], ["at", ["Option", "Int"]], ["when_quiet", "Bool"]] } },
"Event": { params: [], union: [["Ask", ["Asked"]], ["Cancel", []], ["Tick", []]] },
"Step": { params: [], union: [["Scheduled", []], ["Waiting", []], ["Pausing", []]] },
"Plan": { params: [], alias: { record: [["reason", "String"], ["asked", "Int"], ["at", ["Option", "Int"]], ["waited", ["List", "String"]]] } },
"Wait": { params: [], alias: { record: [["plan", "Plan"], ["since", "Int"], ["seen", ["List", "String"]], ["look", "Int"], ["until", "Int"], ["deadline", "Int"]] } },
"Phase": { params: [], union: [["ForTime", ["Plan", "Int"]], ["ForQuiet", ["Wait"]], ["ForPauses", ["Wait"]], ["ForStops", ["Wait"]], ["Over", []]] },
},
errors: {
"ItsOver": [],
},
sets: {
},
declared: ["Helmd", "Runs", "Threads", "Schedule", "Clock", "Log", "Pending"],
sites: $sites([0,3017,3019,93,21,0,3131,3132,96,24,0,3005,3234,93,9,0,3324,3328,102,48,0,3302,3306,102,26,0,3373,3383,104,19,0,3384,3386,104,30,0,3393,3395,104,39,0,3396,3398,104,42,0,3611,3615,108,78,0,3589,3593,108,56,0,3703,3707,109,76,0,3681,3685,109,54,0,5604,5608,158,46,0,5676,5682,160,17,0,5706,5710,161,24,0,3804,3807,113,15,0,3808,3809,113,19,0,3918,3923,117,24,0,3944,3948,118,21,0,3936,3938,118,13,0,3957,3965,118,34,0,3998,4000,120,17,0,4054,4057,121,19,0,4065,4070,121,30,0,4058,4059,121,23,0,4181,4186,123,53,0,4200,4201,123,72,0,4145,4212,123,17,0,4237,4238,124,25,0,4506,4508,132,17,0,4565,4568,133,19,0,4576,4581,133,30,0,4569,4570,133,23,0,4690,4695,135,50,0,4709,4710,135,69,0,4657,4721,135,17,0,4746,4747,136,25,0,4838,4842,137,25,0,4879,4882,138,37,0,4968,4972,139,86,0,4959,4960,139,77,0,4912,4916,139,30,0,5103,5105,146,17,0,5162,5165,147,19,0,5173,5178,147,30,0,5166,5167,147,23,0,5286,5290,149,50,0,5304,5305,149,68,0,5253,5316,149,17,0,5341,5342,150,25,0,5777,5784,165,34,0,5872,5876,166,88,0,5883,5888,166,99,0,5855,5890,166,71,0,10462,10463,318,20,0,10169,10173,309,27,0,10257,10258,311,43,0,10308,10309,312,45,0,10353,10359,313,39,0,10396,10400,314,37,0,10241,10418,311,27,0,10155,10432,309,13,0,10449,10454,318,7,1,803,804,33,7,0,9743,9744,291,29,0,9750,9751,291,36,0,9779,9780,293,11,0,9804,9805,294,11,0,9820,9821,294,27,0,9833,9834,294,40,0,9863,9864,295,20,0,9878,9879,295,35,0,9885,9886,295,42,1,923,924,42,7,0,9615,9621,286,37,0,9635,9640,286,57,0,9593,9594,286,15,0,9336,9340,278,46,0,9347,9351,278,57,0,9352,9354,278,62,0,9366,9374,278,76,0,9440,9444,279,64,0,9451,9455,279,75,0,9456,9458,279,80,0,9470,9478,279,94,0,9210,9505,276,5,0,9149,9152,272,33,0,9162,9166,272,46,0,9153,9154,272,37,0,9125,9129,272,9,0,8877,8881,262,20,0,8898,8902,263,17,0,8890,8892,263,9,0,8938,8939,264,32,0,8962,8964,265,13,0,8978,8979,265,29,0,9023,9031,266,15,0,8691,8697,255,32,0,8705,8711,255,46,0,8778,8784,257,43,0,8794,8800,257,59,0,8757,8761,257,22,0,8664,8810,255,5,2,1648,1650,52,19,2,1812,1813,57,16,0,8427,8432,246,14,0,8472,8478,247,40,0,8445,8446,247,13,0,8507,8513,248,26,0,8501,8502,248,20,0,8088,8091,237,21,0,8136,8140,238,45,0,8141,8146,238,50,0,8129,8130,238,38,0,8165,8170,238,74,0,8158,8159,238,67,0,8096,8172,238,5,0,8209,8213,239,37,0,8214,8220,239,42,0,8201,8242,239,29,0,8200,8201,239,28,0,8315,8319,240,66,0,8320,8326,240,71,0,8262,8263,240,13,0,8353,8357,241,24,0,8358,8364,241,29,0,8347,8348,241,18,0,7618,7623,220,14,0,7661,7666,221,38,0,7719,7724,223,13,0,7748,7752,224,24,0,7781,7783,226,17,0,7874,7875,228,36,0,7943,7949,229,54,0,7910,7911,229,21,0,7971,7979,230,19,0,7437,7440,215,27,0,7448,7453,215,38,0,7441,7442,215,31,0,7474,7478,216,20,0,7496,7500,216,42,0,7501,7507,216,47,0,7488,7542,216,34,0,6943,6948,201,24,0,6977,6979,203,17,0,7082,7087,205,62,0,7139,7144,206,49,0,7158,7159,206,68,0,7103,7174,206,13,0,7271,7277,207,97,0,7195,7196,207,21,0,7299,7307,208,19,0,6715,6716,195,26,0,6734,6738,196,15,0,6585,6591,190,24,0,6579,6580,190,18,0,6416,6417,183,26,0,6471,6477,184,51,0,6433,6434,184,13,0,6491,6499,185,11,0,6090,6096,173,32,0,6111,6114,173,53,0,2408,2411,67,21,0,2468,2469,68,57,0,2490,2491,68,79], ["restart.telos", "std/int.telos", "std/string.telos", "std/list.telos"]),
};
}
const $program = new Program();
export default $program;
export const UNIT = H.UNIT;
export { Tuple, Variant, RecordValue, RangeValue, Opaque, TelosFailure, display };
const $x0 = (...args) => $program.call("wait_for", ...args);
export { $x0 as wait_for };
const $x1 = (...args) => $program.call("begin", ...args);
export { $x1 as begin };
const $x2 = (...args) => $program.call("schedule", ...args);
export { $x2 as schedule };
const $x3 = (...args) => $program.call("keep_schedule", ...args);
export { $x3 as keep_schedule };
const $x4 = (...args) => $program.call("time_came", ...args);
export { $x4 as time_came };
const $x5 = (...args) => $program.call("wait_for_quiet", ...args);
export { $x5 as wait_for_quiet };
const $x6 = (...args) => $program.call("quiet_over", ...args);
export { $x6 as quiet_over };
const $x7 = (...args) => $program.call("pause", ...args);
export { $x7 as pause };
const $x8 = (...args) => $program.call("restart_now", ...args);
export { $x8 as restart_now };
const $x9 = (...args) => $program.call("cancelled", ...args);
export { $x9 as cancelled };
const $x10 = (...args) => $program.call("join", ...args);
export { $x10 as join };
const $x11 = (...args) => $program.call("still_busy", ...args);
export { $x11 as still_busy };
const $x12 = (...args) => $program.call("looked", ...args);
export { $x12 as looked };
const $x13 = (...args) => $program.call("shown", ...args);
export { $x13 as shown };
const $x14 = (...args) => $program.call("show", ...args);
export { $x14 as show };
const $x15 = (...args) => $program.call("span", ...args);
export { $x15 as span };
const $x16 = (...args) => $program.call("two", ...args);
export { $x16 as two };
const $x17 = (...args) => $program.call("restart", ...args);
export { $x17 as restart };
