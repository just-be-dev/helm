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
lt(a, b, site) {
if ($isInt(a) && $isInt(b)) return a < b;
if (a instanceof $Float && b instanceof $Float) return a.v < b.v;
if (typeof a === "string" && typeof b === "string") return textOrder(a, b) < 0;
throw trap("type-mismatch", `< expects Int operands, got ${show(a)} and ${show(b)}`, site);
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
let $most = Infinity;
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
class Builtin {}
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
}
throw internal("an unknown builtin");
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
const keep$0f = new $Fn(keep$0, 1, "keep", null, null, null, null);
const pause$1f = new $Fn(pause$1, 3, "pause", null, null, null, null);
const resume$2f = new $Fn(resume$2, 3, "resume", null, null, null, null);
const stop$3f = new $Fn(stop$3, 2, "stop", null, null, null, null);
const stop_now$4f = new $Fn(stop_now$4, 3, "stop_now", null, null, null, null);
const cut_short$5f = new $Fn(cut_short$5, 2, "cut_short", null, null, null, null);
const finished$6f = new $Fn(finished$6, 3, "finished", null, null, null, null);
const lost$7f = new $Fn(lost$7, 2, "lost", null, null, null, null);
const recover$8f = new $Fn(recover$8, 3, "recover", null, null, null, null);
const C$20 = $ctor(3, "Role", "Worker", 0);
const C$21 = $ctor(3, "Recovery", "TellAgent", 0);
const C$19 = $ctor(3, "Role", "Agent", 0);
const C$22 = $ctor(3, "Recovery", "Wake", 1);
const C$23 = $ctor(3, "Recovery", "GiveUp", 1);
const C$13 = $ctor(3, "Phase", "Resting", 1);
const C$17 = $ctor(3, "Phase", "Drained", 0);
const C$4 = $ctor(3, "Reason", "User", 0);
const E$3 = $effect("Slots", [{ name: "Leave", n: 0, fallible: false, unit: true, wrap: 0, answer: "Unit" }], [], false);
const E$4 = $effect("Clock", [{ name: "Now", n: 0, fallible: false, unit: false, wrap: 0, answer: "String" }], [], false);
const C$11 = $ctor(3, "Left", "AtRest", 0);
const C$16 = $ctor(3, "Phase", "Paused", 3);
const C$14 = $ctor(3, "Phase", "Running", 0);
const C$15 = $ctor(3, "Phase", "Pausing", 2);
const E$1 = $effect("Pi", [{ name: "TakeQueue", n: 0, fallible: false, unit: true, wrap: 0, answer: "Unit" }, { name: "Abort", n: 0, fallible: false, unit: true, wrap: 0, answer: "Unit" }, { name: "AbortAfterCompaction", n: 0, fallible: false, unit: true, wrap: 0, answer: "Unit" }], [], false);
const C$5 = $ctor(3, "Reason", "Restart", 0);
const C$7 = $ctor(3, "Rest", "NeedsInput", 0);
const C$6 = $ctor(3, "Rest", "Idle", 0);
const C$12 = $ctor(3, "Left", "MidRun", 0);
const E$2 = $effect("Inbox", [{ name: "Continue", n: 1, fallible: false, unit: true, wrap: 0, answer: "Unit" }], [], false);
const C$3 = $ctor(1, "Option", "None", 0);
const C$8 = $ctor(3, "Rest", "Interrupted", 0);
const C$10 = $ctor(3, "Rest", "Stopped", 0);
const C$18 = $ctor(3, "Phase", "Archived", 0);
const E$5 = $effect("Life", [{ name: "Pause", n: 1, fallible: false, unit: false, wrap: 0, answer: "Bool" }, { name: "Resume", n: 1, fallible: false, unit: false, wrap: 0, answer: "Bool" }, { name: "Stop", n: 0, fallible: false, unit: true, wrap: 0, answer: "Unit" }, { name: "StopNow", n: 1, fallible: false, unit: false, wrap: 0, answer: "Bool" }, { name: "CutShort", n: 0, fallible: false, unit: true, wrap: 0, answer: "Unit" }, { name: "Finished", n: 1, fallible: false, unit: true, wrap: 0, answer: "Unit" }, { name: "Lost", n: 0, fallible: false, unit: true, wrap: 0, answer: "Unit" }], [], false);
const D$0 = $def({ name: "ThreadLife", effect: E$5, params: 2, setup: ThreadLife$0_setup, clauses: [ThreadLife$0_Pause$, ThreadLife$0_Resume$, ThreadLife$0_Stop$, ThreadLife$0_StopNow$, ThreadLife$0_CutShort$, ThreadLife$0_Finished$, ThreadLife$0_Lost$], direct: [true, true, true, true, true, true, true], machine: true });
const E$0 = $effect("Record", [{ name: "Save", n: 1, fallible: false, unit: true, wrap: 0, answer: "Unit" }], [], false);
function recover$8($d, $s, role, times, most) {
let $1, $2, $3;
if (typeof role === "object" && $isErr(role)) return $Err(role);
if (role === C$20.none) {
return C$21.none;
}
if (role === C$19.none) {
if (typeof times === "number" && typeof most === "number") {
$1 = times < most;
} else {
if (typeof times === "object" && $isErr(times)) return $Err(times);
if (typeof most === "object" && $isErr(most)) return $Err(most);
$1 = $.lt(times, most, 0);
}
if ($1) {
return new $V1(C$22, (typeof times === "number" && ($2 = times + 1) <= 9007199254740991 ? $2 : $.add(times, 1, 1)));
}
return new $V1(C$23, (typeof times === "number" && ($2 = times + 1) <= 9007199254740991 ? $2 : $.add(times, 1, 2)));
}
throw $noMatch(role, "match", 3);
}
function ThreadLife$0_setup($d, $s, saved, thread) {
if (typeof saved === "object" && $isErr(saved)) return $fail(saved, null);
return $ready([thread], saved);
}
function ThreadLife$0_Pause$($d, $s, a0, $c) {
if ($d > $D) return $deep(2, ThreadLife$0_Pause$r, [$s, a0, $c]);
let state, by, next, since, since_2, left, s, $1, $2, $pc = 0;
$L: {
state = $s.state;
if (((state.k === C$13) || (state === C$17.none)) && a0 === C$4.none) {
if (($1 = $perform($d + 1, E$3, 0, [], 4, true)) === $S) { $pc = 1; break $L; }
if (($1 = $perform($d + 1, E$4, 0, [], 5, true)) === $S) { $pc = 2; break $L; }
if (($2 = keep$0($d + 1, null, new $VN(C$16, [C$4.none, $1, C$11.none]))) === $S) { $pc = 3; break $L; }
return new $T2($2, true);
}
if (state === C$14.none) {
by = a0;
if (typeof by === "object" && $isErr(by)) return $fail(by, null);
if (($1 = $perform($d + 1, E$4, 0, [], 6, true)) === $S) { $pc = 4; break $L; }
if (($2 = keep$0($d + 1, null, new $V2(C$15, by, $1))) === $S) { $pc = 5; break $L; }
next = $2;
if (($1 = $perform($d + 1, E$1, 0, [], 7, true)) === $S) { $pc = 6; break $L; }
return new $T2(next, true);
}
if (state.k === C$15 && state._0 === C$5.none && a0 === C$4.none) {
since = state._1;
if (typeof since === "object" && $isErr(since)) return $fail(since, null);
if (($1 = keep$0($d + 1, null, new $V2(C$15, C$4.none, since))) === $S) { $pc = 7; break $L; }
return new $T2($1, true);
}
if (state.k === C$16 && state._0 === C$5.none && a0 === C$4.none) {
since_2 = state._1;
left = state._2;
if (typeof since_2 === "object" && $isErr(since_2)) return $fail(since_2, null);
if (typeof left === "object" && $isErr(left)) return $fail(left, null);
if (($1 = keep$0($d + 1, null, new $VN(C$16, [C$4.none, since_2, left]))) === $S) { $pc = 8; break $L; }
return new $T2($1, true);
}
s = state;
if (typeof s === "object" && $isErr(s)) return $fail(s, null);
return new $T2(s, false);
}
return $keep(2, ThreadLife$0_Pause$r, $pc, [$s, a0, $c, state, by, next, since, since_2, left, s, $1, $2], null);
}
function ThreadLife$0_Pause$r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, $s = $x[0], a0 = $x[1], $c = $x[2], state = $x[3], by = $x[4], next = $x[5], since = $x[6], since_2 = $x[7], left = $x[8], s = $x[9], $1 = $x[10], $2 = $x[11];
$L: {
if ($pc === 0) {
state = $s.state;
}
if ($pc <= 3) {
if ($pc !== 0 || ((state.k === C$13) || (state === C$17.none)) && a0 === C$4.none) {
if ($pc <= 1) {
if (($1 = $pc === 0 ? $perform(1, E$3, 0, [], 4, true) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
}
if ($pc <= 2) {
if (($1 = $pc === 0 ? $perform(1, E$4, 0, [], 5, true) : ($pc = 0, $v)) === $S) { $pc = 2; break $L; }
}
if (($2 = $pc === 0 ? keep$0(1, null, new $VN(C$16, [C$4.none, $1, C$11.none])) : ($pc = 0, $v)) === $S) { $pc = 3; break $L; }
return new $T2($2, true);
}
}
if ($pc <= 6) {
if ($pc !== 0 || state === C$14.none) {
if ($pc === 0) {
by = a0;
if (typeof by === "object" && $isErr(by)) return $fail(by, null);
}
if ($pc <= 4) {
if (($1 = $pc === 0 ? $perform(1, E$4, 0, [], 6, true) : ($pc = 0, $v)) === $S) { $pc = 4; break $L; }
}
if ($pc <= 5) {
if (($2 = $pc === 0 ? keep$0(1, null, new $V2(C$15, by, $1)) : ($pc = 0, $v)) === $S) { $pc = 5; break $L; }
}
if ($pc === 0) {
next = $2;
}
if (($1 = $pc === 0 ? $perform(1, E$1, 0, [], 7, true) : ($pc = 0, $v)) === $S) { $pc = 6; break $L; }
return new $T2(next, true);
}
}
if ($pc <= 7) {
if ($pc !== 0 || state.k === C$15 && state._0 === C$5.none && a0 === C$4.none) {
if ($pc === 0) {
since = state._1;
if (typeof since === "object" && $isErr(since)) return $fail(since, null);
}
if (($1 = $pc === 0 ? keep$0(1, null, new $V2(C$15, C$4.none, since)) : ($pc = 0, $v)) === $S) { $pc = 7; break $L; }
return new $T2($1, true);
}
}
if ($pc !== 0 || state.k === C$16 && state._0 === C$5.none && a0 === C$4.none) {
if ($pc === 0) {
since_2 = state._1;
left = state._2;
if (typeof since_2 === "object" && $isErr(since_2)) return $fail(since_2, null);
if (typeof left === "object" && $isErr(left)) return $fail(left, null);
}
if (($1 = $pc === 0 ? keep$0(1, null, new $VN(C$16, [C$4.none, since_2, left])) : ($pc = 0, $v)) === $S) { $pc = 8; break $L; }
return new $T2($1, true);
}
s = state;
if (typeof s === "object" && $isErr(s)) return $fail(s, null);
return new $T2(s, false);
}
return $keep(2, ThreadLife$0_Pause$r, $pc, [$s, a0, $c, state, by, next, since, since_2, left, s, $1, $2], null);
}
function ThreadLife$0_Resume$($d, $s, a0, $c) {
if ($d > $D) return $deep(2, ThreadLife$0_Resume$r, [$s, a0, $c]);
let state, s, by, left, thread, next, thread_2, next_2, s_2, $1, $2, $3, $4, $pc = 0;
$L: {
state = $s.state;
if (((state.k === C$15 && state._0 === C$4.none) || (state.k === C$16 && state._0 === C$4.none)) && a0 === C$5.none) {
s = state;
if (typeof s === "object" && $isErr(s)) return $fail(s, null);
return new $T2(s, false);
}
if (state.k === C$15) {
if (($1 = keep$0($d + 1, null, C$14.none)) === $S) { $pc = 1; break $L; }
return new $T2($1, true);
}
if (state.k === C$16) {
by = state._0;
left = state._2;
thread = $s.env[0];
if (!(($1 = thread.$asked) !== undefined)) {
if (typeof thread === "object" && $isErr(thread)) return $fail(thread, null);
$1 = (($2 = thread.$asked) !== undefined ? $2 : $select(0, thread, "asked", 8));
}
if (($3 = keep$0($d + 1, null, new $V1(C$13, (($1 === true || $1 !== false && $notBool($1, "conditional predicate", 9)) ? C$7.none : C$6.none)))) === $S) { $pc = 2; break $L; }
next = $3;
if (typeof left === "object" && $isErr(left)) return $fail(left, null);
$3 = (typeof left !== "object" ? left === C$12.none : $.eq(left, C$12.none, 10));
if ($3) {
$2 = (($1 = thread.$held) !== undefined ? $1 : $select(0, thread, "held", 11));
if (typeof $2 === "object" && $isErr($2)) return $fail($2, null);
$3 = ($2 === false);
}
if ($3) {
if (typeof by === "object" && $isErr(by)) return $fail(by, null);
if (($4 = $perform($d + 1, E$2, 0, [by], 13, false)) === $S) { $pc = 3; break $L; }
}
return new $T2(next, true);
}
if (state === C$17.none) {
thread_2 = $s.env[0];
if (($1 = keep$0($d + 1, null, new $V1(C$13, C$8.none))) === $S) { $pc = 4; break $L; }
next_2 = $1;
if (!(($1 = thread_2.$held) !== undefined)) {
if (typeof thread_2 === "object" && $isErr(thread_2)) return $fail(thread_2, null);
$1 = (($2 = thread_2.$held) !== undefined ? $2 : $select(0, thread_2, "held", 14));
}
if (typeof $1 === "object" && $isErr($1)) return $fail($1, null);
if (($1 === false)) {
if (($3 = $perform($d + 1, E$2, 0, [C$5.none], 16, false)) === $S) { $pc = 5; break $L; }
}
return new $T2(next_2, true);
}
s_2 = state;
if (typeof s_2 === "object" && $isErr(s_2)) return $fail(s_2, null);
return new $T2(s_2, false);
}
return $keep(2, ThreadLife$0_Resume$r, $pc, [$s, a0, $c, state, s, by, left, thread, next, thread_2, next_2, s_2, $1, $2, $3, $4], null);
}
function ThreadLife$0_Resume$r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, $s = $x[0], a0 = $x[1], $c = $x[2], state = $x[3], s = $x[4], by = $x[5], left = $x[6], thread = $x[7], next = $x[8], thread_2 = $x[9], next_2 = $x[10], s_2 = $x[11], $1 = $x[12], $2 = $x[13], $3 = $x[14], $4 = $x[15];
$L: {
if ($pc === 0) {
state = $s.state;
if (((state.k === C$15 && state._0 === C$4.none) || (state.k === C$16 && state._0 === C$4.none)) && a0 === C$5.none) {
s = state;
if (typeof s === "object" && $isErr(s)) return $fail(s, null);
return new $T2(s, false);
}
}
if ($pc <= 1) {
if ($pc !== 0 || state.k === C$15) {
if (($1 = $pc === 0 ? keep$0(1, null, C$14.none) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
return new $T2($1, true);
}
}
if ($pc <= 3) {
if ($pc !== 0 || state.k === C$16) {
if ($pc === 0) {
by = state._0;
left = state._2;
thread = $s.env[0];
if (!(($1 = thread.$asked) !== undefined)) {
if (typeof thread === "object" && $isErr(thread)) return $fail(thread, null);
$1 = (($2 = thread.$asked) !== undefined ? $2 : $select(0, thread, "asked", 8));
}
}
if ($pc <= 2) {
if (($3 = $pc === 0 ? keep$0(1, null, new $V1(C$13, (($1 === true || $1 !== false && $notBool($1, "conditional predicate", 9)) ? C$7.none : C$6.none))) : ($pc = 0, $v)) === $S) { $pc = 2; break $L; }
}
if ($pc === 0) {
next = $3;
if (typeof left === "object" && $isErr(left)) return $fail(left, null);
$3 = (typeof left !== "object" ? left === C$12.none : $.eq(left, C$12.none, 10));
if ($3) {
$2 = (($1 = thread.$held) !== undefined ? $1 : $select(0, thread, "held", 11));
if (typeof $2 === "object" && $isErr($2)) return $fail($2, null);
$3 = ($2 === false);
}
}
if ($pc !== 0 || $3) {
if ($pc === 0) {
if (typeof by === "object" && $isErr(by)) return $fail(by, null);
}
if (($4 = $pc === 0 ? $perform(1, E$2, 0, [by], 13, false) : ($pc = 0, $v)) === $S) { $pc = 3; break $L; }
}
return new $T2(next, true);
}
}
if ($pc !== 0 || state === C$17.none) {
if ($pc === 0) {
thread_2 = $s.env[0];
}
if ($pc <= 4) {
if (($1 = $pc === 0 ? keep$0(1, null, new $V1(C$13, C$8.none)) : ($pc = 0, $v)) === $S) { $pc = 4; break $L; }
}
if ($pc === 0) {
next_2 = $1;
if (!(($1 = thread_2.$held) !== undefined)) {
if (typeof thread_2 === "object" && $isErr(thread_2)) return $fail(thread_2, null);
$1 = (($2 = thread_2.$held) !== undefined ? $2 : $select(0, thread_2, "held", 14));
}
if (typeof $1 === "object" && $isErr($1)) return $fail($1, null);
}
if ($pc !== 0 || ($1 === false)) {
if (($3 = $pc === 0 ? $perform(1, E$2, 0, [C$5.none], 16, false) : ($pc = 0, $v)) === $S) { $pc = 5; break $L; }
}
return new $T2(next_2, true);
}
s_2 = state;
if (typeof s_2 === "object" && $isErr(s_2)) return $fail(s_2, null);
return new $T2(s_2, false);
}
return $keep(2, ThreadLife$0_Resume$r, $pc, [$s, a0, $c, state, s, by, left, thread, next, thread_2, next_2, s_2, $1, $2, $3, $4], null);
}
function ThreadLife$0_Stop$($d, $s, $c) {
if ($d > $D) return $deep(2, ThreadLife$0_Stop$r, [$s, $c]);
let state, s, $1, $pc = 0;
$L: {
state = $s.state;
if (state.k === C$15) {
return ($1 = keep$0($d + 1, null, C$14.none)) === $S ? $tailBody() : $1;
}
if (state.k === C$16) {
return ($1 = keep$0($d + 1, null, new $V1(C$13, C$10.none))) === $S ? $tailBody() : $1;
}
if (state === C$17.none) {
return ($1 = keep$0($d + 1, null, new $V1(C$13, C$8.none))) === $S ? $tailBody() : $1;
}
s = state;
if (typeof s === "object" && $isErr(s)) return $fail(s, null);
return s;
}
return $keep(2, ThreadLife$0_Stop$r, $pc, [$s, $c, state, s, $1], null);
}
function ThreadLife$0_Stop$r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, $s = $x[0], $c = $x[1], state = $x[2], s = $x[3], $1 = $x[4];
$L: {
state = $s.state;
if (state.k === C$15) {
return ($1 = keep$0(1, null, C$14.none)) === $S ? $tailBody() : $1;
}
if (state.k === C$16) {
return ($1 = keep$0(1, null, new $V1(C$13, C$10.none))) === $S ? $tailBody() : $1;
}
if (state === C$17.none) {
return ($1 = keep$0(1, null, new $V1(C$13, C$8.none))) === $S ? $tailBody() : $1;
}
s = state;
if (typeof s === "object" && $isErr(s)) return $fail(s, null);
return s;
}
return $keep(2, ThreadLife$0_Stop$r, $pc, [$s, $c, state, s, $1], null);
}
function ThreadLife$0_StopNow$($d, $s, a0, $c) {
if ($d > $D) return $deep(2, ThreadLife$0_StopNow$r, [$s, a0, $c]);
let state, s, next, s_2, s_3, $1, $2, $pc = 0;
$L: {
state = $s.state;
if (((state === C$14.none) || (state.k === C$15)) && a0 === true) {
s = state;
if (($1 = $perform($d + 1, E$1, 2, [], 17, true)) === $S) { $pc = 1; break $L; }
if (typeof s === "object" && $isErr(s)) return $fail(s, null);
return new $T2(s, false);
}
if (state === C$14.none && a0 === false) {
if (($1 = $perform($d + 1, E$4, 0, [], 18, true)) === $S) { $pc = 2; break $L; }
if (($2 = keep$0($d + 1, null, new $V2(C$15, C$5.none, $1))) === $S) { $pc = 3; break $L; }
next = $2;
if (($1 = $perform($d + 1, E$1, 1, [], 19, true)) === $S) { $pc = 4; break $L; }
return new $T2(next, true);
}
if (state.k === C$15 && a0 === false) {
s_2 = state;
if (($1 = $perform($d + 1, E$1, 1, [], 20, true)) === $S) { $pc = 5; break $L; }
if (typeof s_2 === "object" && $isErr(s_2)) return $fail(s_2, null);
return new $T2(s_2, true);
}
s_3 = state;
if (typeof s_3 === "object" && $isErr(s_3)) return $fail(s_3, null);
return new $T2(s_3, false);
}
return $keep(2, ThreadLife$0_StopNow$r, $pc, [$s, a0, $c, state, s, next, s_2, s_3, $1, $2], null);
}
function ThreadLife$0_StopNow$r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, $s = $x[0], a0 = $x[1], $c = $x[2], state = $x[3], s = $x[4], next = $x[5], s_2 = $x[6], s_3 = $x[7], $1 = $x[8], $2 = $x[9];
$L: {
if ($pc === 0) {
state = $s.state;
}
if ($pc <= 1) {
if ($pc !== 0 || ((state === C$14.none) || (state.k === C$15)) && a0 === true) {
if ($pc === 0) {
s = state;
}
if (($1 = $pc === 0 ? $perform(1, E$1, 2, [], 17, true) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
if (typeof s === "object" && $isErr(s)) return $fail(s, null);
return new $T2(s, false);
}
}
if ($pc <= 4) {
if ($pc !== 0 || state === C$14.none && a0 === false) {
if ($pc <= 2) {
if (($1 = $pc === 0 ? $perform(1, E$4, 0, [], 18, true) : ($pc = 0, $v)) === $S) { $pc = 2; break $L; }
}
if ($pc <= 3) {
if (($2 = $pc === 0 ? keep$0(1, null, new $V2(C$15, C$5.none, $1)) : ($pc = 0, $v)) === $S) { $pc = 3; break $L; }
}
if ($pc === 0) {
next = $2;
}
if (($1 = $pc === 0 ? $perform(1, E$1, 1, [], 19, true) : ($pc = 0, $v)) === $S) { $pc = 4; break $L; }
return new $T2(next, true);
}
}
if ($pc !== 0 || state.k === C$15 && a0 === false) {
if ($pc === 0) {
s_2 = state;
}
if (($1 = $pc === 0 ? $perform(1, E$1, 1, [], 20, true) : ($pc = 0, $v)) === $S) { $pc = 5; break $L; }
if (typeof s_2 === "object" && $isErr(s_2)) return $fail(s_2, null);
return new $T2(s_2, true);
}
s_3 = state;
if (typeof s_3 === "object" && $isErr(s_3)) return $fail(s_3, null);
return new $T2(s_3, false);
}
return $keep(2, ThreadLife$0_StopNow$r, $pc, [$s, a0, $c, state, s, next, s_2, s_3, $1, $2], null);
}
function ThreadLife$0_CutShort$($d, $s, $c) {
if ($d > $D) return $deep(2, ThreadLife$0_CutShort$r, [$s, $c]);
let state, by, since, by_2, since_2, next, s, $1, $pc = 0;
$L: {
state = $s.state;
if (((state.k === C$15 && (by = state._0, since = state._1, true)) || (state.k === C$16 && (by = state._0, since = state._1, true)))) {
by_2 = by;
since_2 = since;
if (typeof by_2 === "object" && $isErr(by_2)) return $fail(by_2, null);
if (typeof since_2 === "object" && $isErr(since_2)) return $fail(since_2, null);
return ($1 = keep$0($d + 1, null, new $VN(C$16, [by_2, since_2, C$12.none]))) === $S ? $tailBody() : $1;
}
if (state === C$14.none) {
if (($1 = keep$0($d + 1, null, new $V1(C$13, C$6.none))) === $S) { $pc = 2; break $L; }
next = $1;
if (($1 = $perform($d + 1, E$2, 0, [C$4.none], 21, false)) === $S) { $pc = 3; break $L; }
return next;
}
if (((state.k === C$13) || (state === C$17.none) || (state === C$18.none))) {
s = state;
if (typeof s === "object" && $isErr(s)) return $fail(s, null);
return s;
}
throw $noClause($c, []);
}
return $keep(2, ThreadLife$0_CutShort$r, $pc, [$s, $c, state, by, since, by_2, since_2, next, s, $1], null);
}
function ThreadLife$0_CutShort$r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, $s = $x[0], $c = $x[1], state = $x[2], by = $x[3], since = $x[4], by_2 = $x[5], since_2 = $x[6], next = $x[7], s = $x[8], $1 = $x[9];
$L: {
if ($pc === 0) {
state = $s.state;
if (((state.k === C$15 && (by = state._0, since = state._1, true)) || (state.k === C$16 && (by = state._0, since = state._1, true)))) {
by_2 = by;
since_2 = since;
if (typeof by_2 === "object" && $isErr(by_2)) return $fail(by_2, null);
if (typeof since_2 === "object" && $isErr(since_2)) return $fail(since_2, null);
return ($1 = keep$0(1, null, new $VN(C$16, [by_2, since_2, C$12.none]))) === $S ? $tailBody() : $1;
}
}
if ($pc !== 0 || state === C$14.none) {
if ($pc <= 2) {
if (($1 = $pc === 0 ? keep$0(1, null, new $V1(C$13, C$6.none)) : ($pc = 0, $v)) === $S) { $pc = 2; break $L; }
}
if ($pc === 0) {
next = $1;
}
if (($1 = $pc === 0 ? $perform(1, E$2, 0, [C$4.none], 21, false) : ($pc = 0, $v)) === $S) { $pc = 3; break $L; }
return next;
}
if (((state.k === C$13) || (state === C$17.none) || (state === C$18.none))) {
s = state;
if (typeof s === "object" && $isErr(s)) return $fail(s, null);
return s;
}
throw $noClause($c, []);
}
return $keep(2, ThreadLife$0_CutShort$r, $pc, [$s, $c, state, by, since, by_2, since_2, next, s, $1], null);
}
function ThreadLife$0_Finished$($d, $s, a0, $c) {
if ($d > $D) return $deep(2, ThreadLife$0_Finished$r, [$s, a0, $c]);
let state, since, since_2, rest, $1, $pc = 0;
$L: {
state = $s.state;
if (((state.k === C$15 && state._0 === C$4.none && (since = state._1, true)) || (state.k === C$16 && state._0 === C$4.none && (since = state._1, true))) && a0 === C$6.none) {
since_2 = since;
if (typeof since_2 === "object" && $isErr(since_2)) return $fail(since_2, null);
return ($1 = keep$0($d + 1, null, new $VN(C$16, [C$4.none, since_2, C$11.none]))) === $S ? $tailBody() : $1;
}
if (state === C$18.none) {
return C$18.none;
}
rest = a0;
if (typeof rest === "object" && $isErr(rest)) return $fail(rest, null);
return ($1 = keep$0($d + 1, null, new $V1(C$13, rest))) === $S ? $tailBody() : $1;
}
return $keep(2, ThreadLife$0_Finished$r, $pc, [$s, a0, $c, state, since, since_2, rest, $1], null);
}
function ThreadLife$0_Finished$r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, $s = $x[0], a0 = $x[1], $c = $x[2], state = $x[3], since = $x[4], since_2 = $x[5], rest = $x[6], $1 = $x[7];
$L: {
state = $s.state;
if (((state.k === C$15 && state._0 === C$4.none && (since = state._1, true)) || (state.k === C$16 && state._0 === C$4.none && (since = state._1, true))) && a0 === C$6.none) {
since_2 = since;
if (typeof since_2 === "object" && $isErr(since_2)) return $fail(since_2, null);
return ($1 = keep$0(1, null, new $VN(C$16, [C$4.none, since_2, C$11.none]))) === $S ? $tailBody() : $1;
}
if (state === C$18.none) {
return C$18.none;
}
rest = a0;
if (typeof rest === "object" && $isErr(rest)) return $fail(rest, null);
return ($1 = keep$0(1, null, new $V1(C$13, rest))) === $S ? $tailBody() : $1;
}
return $keep(2, ThreadLife$0_Finished$r, $pc, [$s, a0, $c, state, since, since_2, rest, $1], null);
}
function ThreadLife$0_Lost$($d, $s, $c) {
if ($d > $D) return $deep(2, ThreadLife$0_Lost$r, [$s, $c]);
let state, by, since, s, $1, $pc = 0;
$L: {
state = $s.state;
if (state === C$14.none) {
return ($1 = keep$0($d + 1, null, new $V1(C$13, C$8.none))) === $S ? $tailBody() : $1;
}
if (state.k === C$15) {
by = state._0;
since = state._1;
if (typeof by === "object" && $isErr(by)) return $fail(by, null);
if (typeof since === "object" && $isErr(since)) return $fail(since, null);
return ($1 = keep$0($d + 1, null, new $VN(C$16, [by, since, C$12.none]))) === $S ? $tailBody() : $1;
}
if (((state.k === C$13) || (state.k === C$16) || (state === C$17.none) || (state === C$18.none))) {
s = state;
if (typeof s === "object" && $isErr(s)) return $fail(s, null);
return s;
}
throw $noClause($c, []);
}
return $keep(2, ThreadLife$0_Lost$r, $pc, [$s, $c, state, by, since, s, $1], null);
}
function ThreadLife$0_Lost$r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, $s = $x[0], $c = $x[1], state = $x[2], by = $x[3], since = $x[4], s = $x[5], $1 = $x[6];
$L: {
state = $s.state;
if (state === C$14.none) {
return ($1 = keep$0(1, null, new $V1(C$13, C$8.none))) === $S ? $tailBody() : $1;
}
if (state.k === C$15) {
by = state._0;
since = state._1;
if (typeof by === "object" && $isErr(by)) return $fail(by, null);
if (typeof since === "object" && $isErr(since)) return $fail(since, null);
return ($1 = keep$0(1, null, new $VN(C$16, [by, since, C$12.none]))) === $S ? $tailBody() : $1;
}
if (((state.k === C$13) || (state.k === C$16) || (state === C$17.none) || (state === C$18.none))) {
s = state;
if (typeof s === "object" && $isErr(s)) return $fail(s, null);
return s;
}
throw $noClause($c, []);
}
return $keep(2, ThreadLife$0_Lost$r, $pc, [$s, $c, state, by, since, s, $1], null);
}
function given$1862($d, $s) {
if ($d > $D) return $deep(2, given$1862r, [$s]);
let $1, $pc = 0;
$L: {
if (($1 = $perform($d + 1, E$5, 6, [], 23, true)) === $S) { $pc = 1; break $L; }
return $1;
}
return $keep(2, given$1862r, $pc, [$s, $1], null, $s[0]);
}
function given$1862r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, $s = $x[0], $1 = $x[1];
$L: {
if (($1 = $pc === 0 ? $perform(1, E$5, 6, [], 23, true) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
return $1;
}
return $keep(2, given$1862r, $pc, [$s, $1], null, $s[0]);
}
function lost$7($d, $s, saved, thread) {
if ($d > $D) return $deep(1, lost$7r, [saved, thread]);
let $1, $2, $pc = 0, $an = null;
$L: {
if (typeof saved === "object" && $isErr(saved)) return $Err(saved);
if (typeof thread === "object" && $isErr(thread)) return $Err(thread);
if (($2 = $call($d + 1, D$0, [saved, thread], 22, false)) === $S) { $pc = 1; break $L; }
if (($1 = $given($d + 1, $2, given$1862, [$an ??= {}], null, null, 24)) === $S) { $pc = 2; break $L; }
return $ret($1);
}
return $keep(1, lost$7r, $pc, [saved, thread, $1, $2], $an);
}
function lost$7r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, saved = $x[0], thread = $x[1], $1 = $x[2], $2 = $x[3], $an = $f.anchor;
$L: {
if ($pc === 0) {
if (typeof saved === "object" && $isErr(saved)) return $Err(saved);
if (typeof thread === "object" && $isErr(thread)) return $Err(thread);
}
if ($pc <= 1) {
if (($2 = $pc === 0 ? $call(1, D$0, [saved, thread], 22, false) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
}
if (($1 = $pc === 0 ? $given(1, $2, given$1862, [$an ??= {}], null, null, 24) : ($pc = 0, $v)) === $S) { $pc = 2; break $L; }
return $ret($1);
}
return $keep(1, lost$7r, $pc, [saved, thread, $1, $2], $an);
}
function given$1810($d, $s) {
if ($d > $D) return $deep(2, given$1810r, [$s]);
let rest, $1, $pc = 0;
$L: {
rest = $s[1];
if (typeof rest === "object" && $isErr(rest)) return $fail(rest, $s[0]);
return ($1 = $perform($d + 1, E$5, 5, [rest], 26, false)) === $S ? $tailBody() : $1;
}
return $keep(2, given$1810r, $pc, [$s, rest, $1], null, $s[0]);
}
function given$1810r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, $s = $x[0], rest = $x[1], $1 = $x[2];
$L: {
rest = $s[1];
if (typeof rest === "object" && $isErr(rest)) return $fail(rest, $s[0]);
return ($1 = $perform(1, E$5, 5, [rest], 26, false)) === $S ? $tailBody() : $1;
}
return $keep(2, given$1810r, $pc, [$s, rest, $1], null, $s[0]);
}
function finished$6($d, $s, saved, thread, rest) {
if ($d > $D) return $deep(1, finished$6r, [saved, thread, rest]);
let $1, $2, $pc = 0, $an = null;
$L: {
if (typeof saved === "object" && $isErr(saved)) return $Err(saved);
if (typeof thread === "object" && $isErr(thread)) return $Err(thread);
if (($2 = $call($d + 1, D$0, [saved, thread], 25, false)) === $S) { $pc = 1; break $L; }
if (($1 = $given($d + 1, $2, given$1810, [$an ??= {}, rest], null, null, 27)) === $S) { $pc = 2; break $L; }
return $ret($1);
}
return $keep(1, finished$6r, $pc, [saved, thread, rest, $1, $2], $an);
}
function finished$6r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, saved = $x[0], thread = $x[1], rest = $x[2], $1 = $x[3], $2 = $x[4], $an = $f.anchor;
$L: {
if ($pc === 0) {
if (typeof saved === "object" && $isErr(saved)) return $Err(saved);
if (typeof thread === "object" && $isErr(thread)) return $Err(thread);
}
if ($pc <= 1) {
if (($2 = $pc === 0 ? $call(1, D$0, [saved, thread], 25, false) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
}
if (($1 = $pc === 0 ? $given(1, $2, given$1810, [$an ??= {}, rest], null, null, 27) : ($pc = 0, $v)) === $S) { $pc = 2; break $L; }
return $ret($1);
}
return $keep(1, finished$6r, $pc, [saved, thread, rest, $1, $2], $an);
}
function given$1748($d, $s) {
if ($d > $D) return $deep(2, given$1748r, [$s]);
let $1, $pc = 0;
$L: {
if (($1 = $perform($d + 1, E$5, 4, [], 29, true)) === $S) { $pc = 1; break $L; }
return $1;
}
return $keep(2, given$1748r, $pc, [$s, $1], null, $s[0]);
}
function given$1748r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, $s = $x[0], $1 = $x[1];
$L: {
if (($1 = $pc === 0 ? $perform(1, E$5, 4, [], 29, true) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
return $1;
}
return $keep(2, given$1748r, $pc, [$s, $1], null, $s[0]);
}
function cut_short$5($d, $s, saved, thread) {
if ($d > $D) return $deep(1, cut_short$5r, [saved, thread]);
let $1, $2, $pc = 0, $an = null;
$L: {
if (typeof saved === "object" && $isErr(saved)) return $Err(saved);
if (typeof thread === "object" && $isErr(thread)) return $Err(thread);
if (($2 = $call($d + 1, D$0, [saved, thread], 28, false)) === $S) { $pc = 1; break $L; }
if (($1 = $given($d + 1, $2, given$1748, [$an ??= {}], null, null, 30)) === $S) { $pc = 2; break $L; }
return $ret($1);
}
return $keep(1, cut_short$5r, $pc, [saved, thread, $1, $2], $an);
}
function cut_short$5r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, saved = $x[0], thread = $x[1], $1 = $x[2], $2 = $x[3], $an = $f.anchor;
$L: {
if ($pc === 0) {
if (typeof saved === "object" && $isErr(saved)) return $Err(saved);
if (typeof thread === "object" && $isErr(thread)) return $Err(thread);
}
if ($pc <= 1) {
if (($2 = $pc === 0 ? $call(1, D$0, [saved, thread], 28, false) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
}
if (($1 = $pc === 0 ? $given(1, $2, given$1748, [$an ??= {}], null, null, 30) : ($pc = 0, $v)) === $S) { $pc = 2; break $L; }
return $ret($1);
}
return $keep(1, cut_short$5r, $pc, [saved, thread, $1, $2], $an);
}
function given$1696($d, $s) {
if ($d > $D) return $deep(2, given$1696r, [$s]);
let compacting, $1, $pc = 0;
$L: {
compacting = $s[1];
if (typeof compacting === "object" && $isErr(compacting)) return $fail(compacting, $s[0]);
return ($1 = $perform($d + 1, E$5, 3, [compacting], 32, false)) === $S ? $tailBody() : $1;
}
return $keep(2, given$1696r, $pc, [$s, compacting, $1], null, $s[0]);
}
function given$1696r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, $s = $x[0], compacting = $x[1], $1 = $x[2];
$L: {
compacting = $s[1];
if (typeof compacting === "object" && $isErr(compacting)) return $fail(compacting, $s[0]);
return ($1 = $perform(1, E$5, 3, [compacting], 32, false)) === $S ? $tailBody() : $1;
}
return $keep(2, given$1696r, $pc, [$s, compacting, $1], null, $s[0]);
}
function stop_now$4($d, $s, saved, thread, compacting) {
if ($d > $D) return $deep(1, stop_now$4r, [saved, thread, compacting]);
let $1, $2, $pc = 0, $an = null;
$L: {
if (typeof saved === "object" && $isErr(saved)) return $Err(saved);
if (typeof thread === "object" && $isErr(thread)) return $Err(thread);
if (($2 = $call($d + 1, D$0, [saved, thread], 31, false)) === $S) { $pc = 1; break $L; }
if (($1 = $given($d + 1, $2, given$1696, [$an ??= {}, compacting], null, null, 33)) === $S) { $pc = 2; break $L; }
return $ret($1);
}
return $keep(1, stop_now$4r, $pc, [saved, thread, compacting, $1, $2], $an);
}
function stop_now$4r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, saved = $x[0], thread = $x[1], compacting = $x[2], $1 = $x[3], $2 = $x[4], $an = $f.anchor;
$L: {
if ($pc === 0) {
if (typeof saved === "object" && $isErr(saved)) return $Err(saved);
if (typeof thread === "object" && $isErr(thread)) return $Err(thread);
}
if ($pc <= 1) {
if (($2 = $pc === 0 ? $call(1, D$0, [saved, thread], 31, false) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
}
if (($1 = $pc === 0 ? $given(1, $2, given$1696, [$an ??= {}, compacting], null, null, 33) : ($pc = 0, $v)) === $S) { $pc = 2; break $L; }
return $ret($1);
}
return $keep(1, stop_now$4r, $pc, [saved, thread, compacting, $1, $2], $an);
}
function given$1634($d, $s) {
if ($d > $D) return $deep(2, given$1634r, [$s]);
let $1, $pc = 0;
$L: {
if (($1 = $perform($d + 1, E$5, 2, [], 35, true)) === $S) { $pc = 1; break $L; }
return $1;
}
return $keep(2, given$1634r, $pc, [$s, $1], null, $s[0]);
}
function given$1634r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, $s = $x[0], $1 = $x[1];
$L: {
if (($1 = $pc === 0 ? $perform(1, E$5, 2, [], 35, true) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
return $1;
}
return $keep(2, given$1634r, $pc, [$s, $1], null, $s[0]);
}
function stop$3($d, $s, saved, thread) {
if ($d > $D) return $deep(1, stop$3r, [saved, thread]);
let $1, $2, $pc = 0, $an = null;
$L: {
if (typeof saved === "object" && $isErr(saved)) return $Err(saved);
if (typeof thread === "object" && $isErr(thread)) return $Err(thread);
if (($2 = $call($d + 1, D$0, [saved, thread], 34, false)) === $S) { $pc = 1; break $L; }
if (($1 = $given($d + 1, $2, given$1634, [$an ??= {}], null, null, 36)) === $S) { $pc = 2; break $L; }
return $ret($1);
}
return $keep(1, stop$3r, $pc, [saved, thread, $1, $2], $an);
}
function stop$3r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, saved = $x[0], thread = $x[1], $1 = $x[2], $2 = $x[3], $an = $f.anchor;
$L: {
if ($pc === 0) {
if (typeof saved === "object" && $isErr(saved)) return $Err(saved);
if (typeof thread === "object" && $isErr(thread)) return $Err(thread);
}
if ($pc <= 1) {
if (($2 = $pc === 0 ? $call(1, D$0, [saved, thread], 34, false) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
}
if (($1 = $pc === 0 ? $given(1, $2, given$1634, [$an ??= {}], null, null, 36) : ($pc = 0, $v)) === $S) { $pc = 2; break $L; }
return $ret($1);
}
return $keep(1, stop$3r, $pc, [saved, thread, $1, $2], $an);
}
function given$1582($d, $s) {
if ($d > $D) return $deep(2, given$1582r, [$s]);
let by, $1, $pc = 0;
$L: {
by = $s[1];
if (typeof by === "object" && $isErr(by)) return $fail(by, $s[0]);
return ($1 = $perform($d + 1, E$5, 1, [by], 38, false)) === $S ? $tailBody() : $1;
}
return $keep(2, given$1582r, $pc, [$s, by, $1], null, $s[0]);
}
function given$1582r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, $s = $x[0], by = $x[1], $1 = $x[2];
$L: {
by = $s[1];
if (typeof by === "object" && $isErr(by)) return $fail(by, $s[0]);
return ($1 = $perform(1, E$5, 1, [by], 38, false)) === $S ? $tailBody() : $1;
}
return $keep(2, given$1582r, $pc, [$s, by, $1], null, $s[0]);
}
function resume$2($d, $s, saved, thread, by) {
if ($d > $D) return $deep(1, resume$2r, [saved, thread, by]);
let $1, $2, $pc = 0, $an = null;
$L: {
if (typeof saved === "object" && $isErr(saved)) return $Err(saved);
if (typeof thread === "object" && $isErr(thread)) return $Err(thread);
if (($2 = $call($d + 1, D$0, [saved, thread], 37, false)) === $S) { $pc = 1; break $L; }
if (($1 = $given($d + 1, $2, given$1582, [$an ??= {}, by], null, null, 39)) === $S) { $pc = 2; break $L; }
return $ret($1);
}
return $keep(1, resume$2r, $pc, [saved, thread, by, $1, $2], $an);
}
function resume$2r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, saved = $x[0], thread = $x[1], by = $x[2], $1 = $x[3], $2 = $x[4], $an = $f.anchor;
$L: {
if ($pc === 0) {
if (typeof saved === "object" && $isErr(saved)) return $Err(saved);
if (typeof thread === "object" && $isErr(thread)) return $Err(thread);
}
if ($pc <= 1) {
if (($2 = $pc === 0 ? $call(1, D$0, [saved, thread], 37, false) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
}
if (($1 = $pc === 0 ? $given(1, $2, given$1582, [$an ??= {}, by], null, null, 39) : ($pc = 0, $v)) === $S) { $pc = 2; break $L; }
return $ret($1);
}
return $keep(1, resume$2r, $pc, [saved, thread, by, $1, $2], $an);
}
function given$1504($d, $s) {
if ($d > $D) return $deep(2, given$1504r, [$s]);
let by, $1, $pc = 0;
$L: {
by = $s[1];
if (typeof by === "object" && $isErr(by)) return $fail(by, $s[0]);
return ($1 = $perform($d + 1, E$5, 0, [by], 43, false)) === $S ? $tailBody() : $1;
}
return $keep(2, given$1504r, $pc, [$s, by, $1], null, $s[0]);
}
function given$1504r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, $s = $x[0], by = $x[1], $1 = $x[2];
$L: {
by = $s[1];
if (typeof by === "object" && $isErr(by)) return $fail(by, $s[0]);
return ($1 = $perform(1, E$5, 0, [by], 43, false)) === $S ? $tailBody() : $1;
}
return $keep(2, given$1504r, $pc, [$s, by, $1], null, $s[0]);
}
function pause$1($d, $s, saved, thread, by) {
if ($d > $D) return $deep(1, pause$1r, [saved, thread, by]);
let $1, $2, $3, $4, $pc = 0, $an = null;
$L: {
if (!(($1 = thread.$held) !== undefined)) {
if (typeof thread === "object" && $isErr(thread)) return $Err(thread);
$1 = (($2 = thread.$held) !== undefined ? $2 : $select(0, thread, "held", 40));
}
if (($1 === true || $1 !== false && $notBool($1, "conditional predicate", 41))) {
return false;
}
if (typeof saved === "object" && $isErr(saved)) return $Err(saved);
if (($4 = $call($d + 1, D$0, [saved, thread], 42, false)) === $S) { $pc = 1; break $L; }
if (($3 = $given($d + 1, $4, given$1504, [$an ??= {}, by], null, null, 44)) === $S) { $pc = 2; break $L; }
return $ret($3);
}
return $keep(1, pause$1r, $pc, [saved, thread, by, $1, $2, $3, $4], $an);
}
function pause$1r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, saved = $x[0], thread = $x[1], by = $x[2], $1 = $x[3], $2 = $x[4], $3 = $x[5], $4 = $x[6], $an = $f.anchor;
$L: {
if ($pc === 0) {
if (!(($1 = thread.$held) !== undefined)) {
if (typeof thread === "object" && $isErr(thread)) return $Err(thread);
$1 = (($2 = thread.$held) !== undefined ? $2 : $select(0, thread, "held", 40));
}
if (($1 === true || $1 !== false && $notBool($1, "conditional predicate", 41))) {
return false;
}
if (typeof saved === "object" && $isErr(saved)) return $Err(saved);
}
if ($pc <= 1) {
if (($4 = $pc === 0 ? $call(1, D$0, [saved, thread], 42, false) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
}
if (($3 = $pc === 0 ? $given(1, $4, given$1504, [$an ??= {}, by], null, null, 44) : ($pc = 0, $v)) === $S) { $pc = 2; break $L; }
return $ret($3);
}
return $keep(1, pause$1r, $pc, [saved, thread, by, $1, $2, $3, $4], $an);
}
function keep$0($d, $s, phase) {
if ($d > $D) return $deep(1, keep$0r, [phase]);
let $1, $pc = 0;
$L: {
if (typeof phase === "object" && $isErr(phase)) return $Err(phase);
if (($1 = $perform($d + 1, E$0, 0, [phase], 45, false)) === $S) { $pc = 1; break $L; }
return phase;
}
return $keep(1, keep$0r, $pc, [phase, $1], null);
}
function keep$0r($f, $v) {
const $x = $f.v;
let $pc = $f.pc, phase = $x[0], $1 = $x[1];
$L: {
if ($pc === 0) {
if (typeof phase === "object" && $isErr(phase)) return $Err(phase);
}
if (($1 = $pc === 0 ? $perform(1, E$0, 0, [phase], 45, false) : ($pc = 0, $v)) === $S) { $pc = 1; break $L; }
return phase;
}
return $keep(1, keep$0r, $pc, [phase, $1], null);
}
P = {
metered: false,
artifact: "98a5658ede3637727950f68fec98db1cbf49863bcdf57895fe96537e5a9493df",
effects: ["Clock", "Inbox", "Life", "Pi", "Record", "Slots", "Wait"],
entries: {
"keep": { f: keep$0f, params: [["phase", "Phase"]], needs: ["Record"] },
"pause": { f: pause$1f, params: [["saved", "Phase"], ["thread", "Thread"], ["by", "Reason"]], needs: ["Clock", "Inbox", "Pi", "Record", "Slots"] },
"resume": { f: resume$2f, params: [["saved", "Phase"], ["thread", "Thread"], ["by", "Reason"]], needs: ["Clock", "Inbox", "Pi", "Record", "Slots"] },
"stop": { f: stop$3f, params: [["saved", "Phase"], ["thread", "Thread"]], needs: ["Clock", "Inbox", "Pi", "Record", "Slots"] },
"stop_now": { f: stop_now$4f, params: [["saved", "Phase"], ["thread", "Thread"], ["compacting", "Bool"]], needs: ["Clock", "Inbox", "Pi", "Record", "Slots"] },
"cut_short": { f: cut_short$5f, params: [["saved", "Phase"], ["thread", "Thread"]], needs: ["Clock", "Inbox", "Pi", "Record", "Slots"] },
"finished": { f: finished$6f, params: [["saved", "Phase"], ["thread", "Thread"], ["rest", "Rest"]], needs: ["Clock", "Inbox", "Pi", "Record", "Slots"] },
"lost": { f: lost$7f, params: [["saved", "Phase"], ["thread", "Thread"]], needs: ["Clock", "Inbox", "Pi", "Record", "Slots"] },
"recover": { f: recover$8f, params: [["role", "Role"], ["times", "Int"], ["most", "Int"]], needs: [] }
},
types: {
"Reason": { params: [], union: [["User", []], ["Restart", []]] },
"Rest": { params: [], union: [["Idle", []], ["NeedsInput", []], ["Interrupted", []], ["Error", []], ["Stopped", []]] },
"Left": { params: [], union: [["AtRest", []], ["MidRun", []]] },
"Phase": { params: [], union: [["Resting", ["Rest"]], ["Running", []], ["Pausing", ["Reason", "String"]], ["Paused", ["Reason", "String", "Left"]], ["Drained", []], ["Archived", []]] },
"Thread": { params: [], alias: { record: [["held", "Bool"], ["asked", "Bool"]] } },
"Role": { params: [], union: [["Agent", []], ["Worker", []]] },
},
errors: {
},
sets: {
},
declared: ["Record", "Pi", "Inbox", "Slots", "Clock", "Life"],
sites: $sites([0,6098,6099,178,24,0,6118,6119,178,44,0,6139,6140,178,65,0,6034,6149,176,5,0,2128,2133,62,15,0,2167,2170,63,34,0,2264,2267,66,43,0,2281,2290,67,12,0,2886,2891,79,40,0,2879,2912,79,33,0,2928,2930,80,14,0,2948,2952,80,34,0,2953,2955,80,39,0,2978,2979,80,64,0,3099,3103,85,16,0,3104,3106,85,21,0,3129,3130,85,46,0,3423,3443,96,12,0,3549,3552,100,48,0,3566,3571,101,12,0,3654,3659,105,12,0,3983,3984,114,23,0,5566,5567,161,31,0,5545,5549,161,10,0,5550,5555,161,15,0,5473,5474,157,41,0,5450,5451,157,18,0,5457,5462,157,25,0,5354,5355,153,35,0,5329,5337,153,10,0,5338,5343,153,19,0,5252,5253,149,46,0,5223,5224,149,17,0,5236,5241,149,30,0,5082,5083,144,31,0,5061,5065,144,10,0,5066,5071,144,15,0,4989,4990,140,37,0,4968,4969,140,16,0,4973,4978,140,21,0,4773,4777,133,16,0,4750,4852,132,5,0,4831,4832,134,45,0,4810,4811,134,24,0,4815,4820,134,29,0,1953,1954,53,16], ["thread-life.telos"]),
};
}
const $program = new Program();
export default $program;
export const UNIT = H.UNIT;
export { Tuple, Variant, RecordValue, RangeValue, Opaque, TelosFailure, display };
const $x0 = (...args) => $program.call("keep", ...args);
export { $x0 as keep };
const $x1 = (...args) => $program.call("pause", ...args);
export { $x1 as pause };
const $x2 = (...args) => $program.call("resume", ...args);
export { $x2 as resume };
const $x3 = (...args) => $program.call("stop", ...args);
export { $x3 as stop };
const $x4 = (...args) => $program.call("stop_now", ...args);
export { $x4 as stop_now };
const $x5 = (...args) => $program.call("cut_short", ...args);
export { $x5 as cut_short };
const $x6 = (...args) => $program.call("finished", ...args);
export { $x6 as finished };
const $x7 = (...args) => $program.call("lost", ...args);
export { $x7 as lost };
const $x8 = (...args) => $program.call("recover", ...args);
export { $x8 as recover };
