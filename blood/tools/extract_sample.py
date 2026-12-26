"""Writes sample/helm.json from the sample data of Helm's Rust app (app/src/sample.rs, scene readme-hero)."""
import json, re, sys
from pathlib import Path
src = Path(sys.argv[1]).read_text()

def block(start, end='}))\n    .unwrap()', open_='{'):
    i = src.index(start); i = src.index('json!(', i) + 6
    depth, j, instr = 0, i, False
    while True:
        c = src[j]
        if instr:
            if c == '\\': j += 1
            elif c == '"': instr = False
        elif c == '"': instr = True
        elif c in '([{': depth += 1
        elif c in ')]}':
            if depth == 0: return src[i:j]
            depth -= 1
        j += 1

def rust_str(name):
    m = re.search(r'let %s = "((?:[^"\\]|\\.)*)";' % name, src)
    return m.group(1)

items = json.loads(block('fn items()'))
status = json.loads(block('fn status()'))
t = block('let read: ThreadReadResult', )
i = src.index('pub fn thread(s: &mut App)')
sub = src[i:]
save = src; src = sub
patch = rust_str('patch')
t = block('let read: ThreadReadResult')
src = save
t = t.replace('"text": test_out', '"text": "(34 lines)"').replace('"diff": patch', '"diff": "%s"' % patch)
t = re.sub(r'usage\((\d+), (\d+), ([\d.]+)\)', r'{"input":\1,"output":\2,"costUsd":\3}', t)
thread = json.loads(t)
thread['transcript']['items'] = [x for x in thread['transcript']['items'] if x['entryId'] != 't15']
activity = [{"threadId": "board-4", "name": "Upgrade the date picker", "state": "running",
             "doing": "running npm test -- date-picker booking --reporter=verbose", "elapsed": "12m", "costUsd": 1.84}]
Path('sample/helm.json').write_text(json.dumps(
    {"router": "→ Docs (addressed)", "status": status, "items": items, "thread": thread, "activity": activity}, ensure_ascii=False, indent=1))
