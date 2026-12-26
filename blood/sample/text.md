# Why checkout flakes

The submit click raced the **payment iframe**: *on a slow CI runner* the click landed before the iframe's `load` event, so the form ~~never posted~~ posted without a token. See the [sequence diagram](helm://artifact/board/sequence), https://ci.acme.dev/runs/4812 or helm://review/board-3.

## What to do

1. Wait for the iframe's `load` event before the click.
2. Retry the submit **once** when the token is missing:
   - only on `401`
   - never on a timeout, which may already have charged the card and must not run twice
3. Say so in the log.

- [x] Reproduce it with the network at 3G
- [ ] Run the suite twenty times

> A retry is safe: the API drops a second `POST /checkout` with the same key.
>
> — Ops

| Option | Where it runs | Cost |
| :-- | :-- | --: |
| Open-source OCR with a layout model | Our own GPU hosts in the **secure** enclave | $1.12 |
| `vision-model` on premises | Rented hardware | $14.80 |

```ts
// Waits until the named iframe has fired `load`.
export async function waitForFrame(page: Page, name: string, timeout = 10_000) {
	const frame = await page.waitForSelector(`iframe[name=${name}]`, { timeout });
	return frame.contentFrame();
}
```

![The checkout page, half loaded](checkout.png)

---

### Smaller

A line that ends here,\
and goes on there.
