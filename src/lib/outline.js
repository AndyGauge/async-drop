// Async Drop — a research log. How a question about an unfinished Rust feature
// ("what does AsyncDrop need?") turned into a measured contribution to the work
// that actually blocks it. Chaptered; page numbers run end-to-end.
//
// NOTE on formatting: the renderer (sveltekitbook/md) supports ONLY **bold**,
// *italic*, [links](url), and [[glossary]] in prose fields. No inline-code
// backticks, no markdown tables. Put code and tables in `steps[].code`, which
// renders as a preformatted block. Keep prose free of backticks and pipes.

const raw = [
  // ──────────── Chapter 1 — Is async finished? ────────────
  {
    chapterId: 'finished',
    chapterNum: 1,
    chapterTitle: 'Is async finished?',
    chapterIntro: 'Rust shipped async/await in 2019. The interesting question six years on is what it still cannot express — and why one of the gaps, async destruction, is harder than it looks.',
    title: 'The half that shipped',
    tldr: 'async/await stabilized in 2019; the ergonomic frontier today is async cleanup, not async syntax.',
    gesture: 'async/await is done. Async *cleanup* is not.',
    body: `Rust stabilized async/await in 1.39 (2019), and the pieces people once tracked as "blockers" have mostly landed: async fn in traits (1.75), async closures (1.85), return-position impl Trait in traits (1.75). The old [areweasyncyet](https://areweasyncyet.rs/) checklist reads, today, as almost entirely checked.

What did **not** finish is the part that does not show up in a syntax cheat-sheet: running asynchronous work when a value goes out of scope. That is the gap this book is about.`,
    eli5: 'Writing async code is a solved problem. Cleaning up async resources automatically when you are done with them is not — and that turns out to be the deep, unfinished part.'
  },
  {
    chapterId: 'finished',
    chapterNum: 1,
    chapterTitle: 'Is async finished?',
    title: 'Where AsyncDrop fits',
    tldr: 'AsyncDrop is RAII for async: cleanup that can .await, run automatically at scope exit.',
    gesture: 'Drop lets you clean up automatically. AsyncDrop lets that cleanup wait.',
    body: `Rust's Drop is RAII: when a value leaves scope, its destructor runs — closing files, releasing locks, freeing memory — with no explicit call. But Drop::drop is synchronous. You cannot .await inside it.

In async code that is a real wall. A database transaction wants to await a COMMIT or ROLLBACK; a connection pool wants to await a release; a buffered writer wants to await a final flush. Today people fake it — block_on inside drop (risking deadlock), spawn a cleanup task (risking the work never running), or a manual async close() that users must remember to call (risking a leak).

**AsyncDrop** is the proposed fix: a destructor that can .await, run automatically at scope exit. It is the missing piece for ergonomic async resource management — and it is unstable, incomplete, and the subject of this investigation.`,
    citation: 'Tracking issue: rust-lang/rust#126482. Use cases gathered on the rust-lang Zulip (#wg-async).',
    link: 'https://github.com/rust-lang/rust/issues/126482',
    eli5: 'Normally Rust cleans up after you the instant a value is no longer needed. AsyncDrop is that same automatic cleanup, but for cleanup steps that themselves have to wait on the network or disk.'
  },

  // ──────────── Chapter 2 — AsyncDrop as it stands ────────────
  {
    chapterId: 'asitstands',
    chapterNum: 2,
    chapterTitle: 'AsyncDrop, as it stands',
    chapterIntro: 'The feature already exists on nightly, gated and marked "incomplete". Reading the trait and the compiler machinery shows how much is built — and where the real holes are.',
    title: 'The trait',
    gesture: 'It is a one-method trait that takes a pinned receiver and returns a future.',
    steps: [
      {
        prose: 'In library/core/src/future/async_drop.rs, the trait is small. Note the pinned receiver and the implicit future from async fn. The shape changed over the feature\'s life — earlier designs used an associated combinator type; this is the current form.',
        code: `#[lang = "async_drop"]
pub trait AsyncDrop {
    async fn drop(self: Pin<&mut Self>);
}`,
        lang: 'rust'
      },
      {
        prose: 'There is also a body-less lang-item function, the async analogue of ptr::drop_in_place. The compiler replaces its body with generated glue that drops fields asynchronously.',
        code: `#[lang = "async_drop_in_place"]
pub async unsafe fn async_drop_in_place<T: ?Sized>(_to_drop: &mut T) {
    // replaced by the real implementation by the compiler
}`,
        lang: 'rust'
      }
    ],
    eli5: 'The feature is just one method named drop that is allowed to be async. Everything hard about it is in what the compiler has to do to call that method automatically.'
  },
  {
    chapterId: 'asitstands',
    chapterNum: 2,
    chapterTitle: 'AsyncDrop, as it stands',
    title: 'It runs — and silently does not',
    tldr: 'Inside an async runtime the async destructor fires; dropped in plain sync code it is silently skipped, with no error. That gap is the whole problem.',
    gesture: 'Inside an async runtime the cleanup runs. In plain synchronous code it just does not — and nothing warns you.',
    body: `The feature does work in the easy case, and it is worth seeing both halves honestly. Below, the same type — a connection guard whose cleanup must await a COMMIT — behaves two completely different ways depending on where it is dropped. The second behaviour, not the first, is why the feature is unfinished.`,
    steps: [
      {
        prose: 'Dropped inside an async context (a runtime driving the future), the async destructor runs at scope exit. This is the demo that "works":',
        code: `async fn do_work() {
    let c = Conn(7);          // Conn: AsyncDrop  (+ a required sync Drop fallback)
    // ...used here; async-dropped at scope exit, inside the runtime
}
// block_on(do_work()) prints:
//   -> async COMMIT for conn 7 (awaited at scope exit)`,
        lang: 'rust'
      },
      {
        prose: 'Move the same value into plain synchronous code — no executor, nowhere to await — and the async cleanup is silently skipped. Only the sync Drop fallback runs, and the compiler accepts it without a warning:',
        code: `fn main() {                   // plain sync context, no executor
    let c = Conn(9);
    // ...dropped here
}
// prints:
//   [sync Drop fallback for conn 9]      <- the async COMMIT never ran`,
        lang: 'rust'
      }
    ],
    citation: 'Both run on the stage1 toolchain (async_drop, gated incomplete, #126482). The sync case compiles without error.',
    eli5: 'In the place async cleanup is designed for, it runs. But drop the same value in ordinary synchronous code and the async cleanup just does not happen — here a backup ran instead, and if there were no backup the work would simply be lost. Worse, the compiler said nothing. Closing or even just detecting that gap is the unsolved problem the rest of this book circles, and it is why "the demo works" must not be read as "the feature works."'
  },
  {
    chapterId: 'asitstands',
    chapterNum: 2,
    chapterTitle: 'AsyncDrop, as it stands',
    title: 'It lowers to a coroutine',
    gesture: 'Async drop is not special codegen — it is rewritten into an ordinary future.',
    body: `Following the lowering through the compiler: a type query (needs_async_drop) decides a value needs async destruction; MIR drop elaboration turns the Drop terminator into a pin / call / poll sequence; shim synthesis builds the drop **coroutine** and its poll; and the coroutine state transform expands it into a real state machine.

The key insight: **async drop is lowered onto the same coroutine machinery that backs every async fn.** That is why it conceptually sits behind coroutines and gen blocks, and why the coroutine's state layout leaks into observable behavior — a recurring source of fragility FIXMEs.`,
    eli5: 'The compiler does not invent a new mechanism for async cleanup. It quietly turns your async destructor into a normal async state machine — the same kind it builds for any async function.'
  },
  {
    chapterId: 'asitstands',
    chapterNum: 2,
    chapterTitle: 'AsyncDrop, as it stands',
    title: 'Two gaps, and what testing them showed',
    gesture: 'One suspected hole turned out to be already closed; the genuinely open one is unions.',
    body: `Two candidate gaps stood out. **Gap 1 — a malformed impl AsyncDrop** (missing or wrong-signature drop). It looked like a possible internal compiler error. Building wrong-signature impls and running them showed otherwise: every malformed signature — sync-not-async, wrong receiver, extra argument, extra generic — is a **hard type-check error** (E0277, E0049, E0050, E0053, plus a dedicated "method should be async or return a future") that aborts before MIR. The delayed-bug in the MIR layer is correct belt-and-suspenders, not a latent bug. Gap 1 is effectively closed.

**Gap 2 — unions.** Synchronous Drop has a guard that rejects union fields needing drop; there is **no async-drop equivalent**. A FIXME in the test suite literally constructs the case that should be illegal. That one is genuinely open — and the cleaner first contribution of the two.`,
    citation: 'Empirically verified on nightly 1.98 (2026-05). FIXME at tests/ui/async-await/async-drop/async-drop-initial.rs.',
    eli5: 'We chased two suspected bugs. The scary one was already handled by the compiler\'s normal error checks. The real open one is mundane: unions with async destructors are not yet rejected the way they should be.'
  },

  // ──────────── Chapter 3 — Why it stalled ────────────
  {
    chapterId: 'stalled',
    chapterNum: 3,
    chapterTitle: 'Why it stalled',
    chapterIntro: 'The codegen is largely built. So why has AsyncDrop been gated "incomplete" and quiet? The answer redirected this entire investigation.',
    title: 'The demand is real',
    gesture: 'Ask practitioners and the use cases pour out — pools, transactions, flushes, cancellation.',
    body: `A 2026 revival thread on the rust-lang Zulip (led by Jess Izen, t-lang) gathered real-world cases. They cluster: **expensive resource-pool cleanup** that must run (Firecracker microVM teardown — Ben Schofield, Tim Crain); **connection and transaction teardown** (database COMMIT/ROLLBACK; diesel's closure-based transaction API exists *purely* to work around the absence of async drop — weiznich); **buffered flush-on-shutdown** (Russell Cohen); **process and deployment teardown** (hydro — ssh disconnect, terraform destroy); and **faithful async cancellation** (Alex Crichton, WASIp3, where cancellation *is* an async operation).

Yosh Wuyts' framing ties it together: without async drop you must choose between **logical races** (if you spawn or send on drop) or **deadlocks** (if you block_on on drop). The workarounds in the wild are exactly that dichotomy playing out.`,
    citation: 'rust-lang Zulip, #wg-async "async drop" revival thread (2026); boats, "Asynchronous clean-up" (without.boats, 2024).',
    link: 'https://without.boats/blog/asynchronous-clean-up/',
    eli5: 'Lots of teams need this. Right now they all use one of a few ugly workarounds, each of which can either drop work on the floor or freeze the program.'
  },
  {
    chapterId: 'stalled',
    chapterNum: 3,
    chapterTitle: 'Why it stalled',
    title: 'Not codegen — the type system',
    gesture: 'The work did not stall on generating code. It stalled on the type system underneath.',
    body: `The decisive message in the thread came from Vadim Petrochenkov, whose team did the last big push. In his words: *we stopped working on it last year because the work was blocked on integration of async drop into the type system, which was blocked on performance issues with default auto traits and on the new trait solver.*

This reframes everything. The codegen — the glue, the shims, the drop elaboration — is mostly **done**. The wall is making the type system able to *guarantee* an async-drop value is never dropped in a synchronous context. That guarantee is downstream of a multi-year types-team effort, so AsyncDrop went quiet when types and lang attention were elsewhere. The in-tree stopgap — requiring a sync Drop alongside every AsyncDrop — is a band-aid for exactly this unsolved problem.`,
    citation: 'Vadim Petrochenkov, rust-lang Zulip (2026). Issues: rust-lang/rust#138781, compiler-team#727.',
    link: 'https://github.com/rust-lang/rust/issues/138781',
    eli5: 'Everyone assumed the hard part was making the compiler emit the cleanup code. It is not. The hard part is teaching the type system to stop you from accidentally cleaning up the async thing in a place where you cannot wait.'
  },
  {
    chapterId: 'stalled',
    chapterNum: 3,
    chapterTitle: 'Why it stalled',
    title: 'The fork: pay the cost, or refuse it',
    tldr: 'AsyncDrop pays for the bound-on-every-type; boats\' poll_cancel refuses to add it, trading the automatic guarantee for shipping now.',
    gesture: 'Given a requirement that would touch every type, you can build it — or design so you never need it.',
    body: `Two proposals, and the next page makes them sharp: they are two answers to one question — whether you accept *a bound on every type*.

**AsyncDrop pays the cost.** It is the full language feature: the compiler tracks async-drop-ness, a default auto trait enforces it, and cleanup runs *automatically* at scope exit, composing with RAII exactly like ordinary Drop. The price is the pervasive bound — and the ecosystem migration to turn it on.

**boats' poll_cancel refuses the cost.** Rather than a destructor the language calls, it is a method that *runtimes* agree to call at the right moments, leaving Future and the type system untouched. It never adds a bound to every type, because it never asks the compiler to *guarantee* cleanup runs — it makes cleanup a runtime convention instead. That is why it could ship now; the trade is the guarantee, since nothing stops a value whose poll_cancel is simply never called. Cooperative, not automatic, and only inside a runtime that honors the contract.

niko matsakis sketches a middle path that also sidesteps the bound for now: a nightly mode that **panics or aborts** if an async-drop value is dropped synchronously — not a static guarantee, but sound enough to let people experiment while the real type-system work continues. The strategic question is whether to pay for the bound (and migrate the ecosystem) or route around it and accept a weaker promise.`,
    eli5: 'The expensive requirement is the invisible rule on every type. AsyncDrop pays for it and gets automatic, guaranteed cleanup. boats\' poll_cancel refuses to add the rule at all — it just asks async runtimes to run cleanup at the right time, which ships sooner but can be skipped. A third, nightly "crash if you misuse it" option lets people try the real thing before the expensive groundwork is finished.'
  },
  {
    chapterId: 'stalled',
    chapterNum: 3,
    chapterTitle: 'Why it stalled',
    title: 'From async cleanup to a bound on every type',
    tldr: 'The chain is short: async cleanup cannot run in a sync context, so the type system must track async-drop-ness, which is auto-trait-shaped, which means an implicit bound on every type.',
    gesture: 'Four steps take you from "cleanup that can wait" to "an invisible requirement on every type in the language."',
    body: `This is the load-bearing link, and it is worth walking slowly, because everything after it is a consequence.

**Step 1 — the hazard.** An async destructor can only run where you can await. Drop a value that has one in a *synchronous* scope — and most scopes are synchronous — and its cleanup cannot run. Either it is silently skipped (the COMMIT never sent, the connection never returned to the pool) or the code blocks and risks deadlock. So the language cannot simply *allow* it; it must **prevent** an async-drop value from being dropped where there is no await.

**Step 2 — so the type system must track it.** To prevent that, the compiler must know, for every type, whether it needs async drop — and the answer must propagate: a struct needs async drop if *any* field does, exactly the way a struct is Send only if *all* its fields are. That structural, "holds for everything unless something opts out" shape is precisely an **auto trait**. Send and Sync are the existing model.

**Step 3 — and the bound must be implicit, everywhere.** To *enforce* the rule, every synchronous drop site must implicitly demand "this type may be dropped synchronously." Since that is essentially every scope in non-async code, the requirement has to ride implicitly on essentially every type — a **default** bound, the way Sized already does. So "may be dropped synchronously" becomes a *default auto trait*, and async-drop types are exactly the ones that lack it.

**Step 4 — and that is why it is hard.** Nothing here is exotic. A default auto trait is just an ordinary structural check — does every field have it? — made **pervasive**, fired on essentially every bound in every crate. The difficulty is not the idea; it is the *everywhere*. Which is precisely why the rest of this book is a measurement: how much does "everywhere" cost, and what does turning it on across the ecosystem actually take.`,
    citation: 'The derivation underlying rust-lang/rust#138781 and nikomatsakis\' "subproblem #2" framing.',
    eli5: 'Why does cleaning up async resources require a new invisible rule on every type? Because the cleanup can only happen where the program is allowed to wait. To stop you from accidentally cleaning up somewhere that cannot wait, the compiler has to know which types need the waiting kind of cleanup, track that through every type that contains them, and check it everywhere a value is destroyed. That last word — everywhere — is the entire cost, and the entire subject of the chapters that follow.'
  },

  // ──────────── Chapter 4 — The solver underneath ────────────
  {
    chapterId: 'solver',
    chapterNum: 4,
    chapterTitle: 'The solver underneath',
    chapterIntro: 'The blocker is "the new trait solver" and "default auto traits". To know what those are — and what can and cannot be optimized — you have to look at the solver as a solver.',
    title: 'Trait resolution is a solver',
    gesture: 'The compiler that checks your bounds is itself a solver, and it is solving a hard problem.',
    body: `Rust's trait system is a logic-programming engine: types are values, traits are predicates, and the trait solver searches for a proof that your bounds hold. Crucially, that problem is **undecidable** in general — trait resolution is Turing-complete — so the compiler defends itself with a recursion limit and known structural shortcuts.

This matters for the async-drop story because the new trait solver (rustc_next_trait_solver, descended from Chalk) is being built precisely to make this engine sound, predictable, and fast enough to carry new obligations — like the ones async drop wants to add.`,
    eli5: 'When the compiler checks "does this type satisfy these requirements?", it is running a little theorem prover. That prover is solving a problem that, in the worst case, no algorithm can finish — so it has guardrails.'
  },
  {
    chapterId: 'solver',
    chapterNum: 4,
    chapterTitle: 'The solver underneath',
    title: 'Programs that break the solver are non-starters',
    gesture: 'You can hand the solver an unsolvable program — but it teaches nothing about performance.',
    steps: [
      {
        prose: 'You can make trait resolution overflow: proving T: A requires proving (T,): A, forever. The compiler emits E0275 with a comically deep nested type. This is undecidability showing up inside the type checker.',
        code: `trait A {}
impl<T> A for T where (T,): A {} // T: A needs (T,): A needs ((T,),): A ...
fn needs<T: A>() {}
fn main() { needs::<()>(); } // error[E0275]: overflow evaluating the requirement`,
        lang: 'rust'
      },
      {
        prose: 'You can even make it spend exponential time: type-level Fibonacci, where fib(n) as a unary number is exponentially large. Measured: fib(16)=0.34s, fib(19)=2.4s, fib(22)=100s. No solver can beat an exponential-size answer.',
        code: `// fib(n+2) = fib(n+1) + fib(n), encoded in trait impls over Peano types.
// fib(22) takes ~100s to compile; fib(24) does not finish in two minutes.`,
        lang: 'rust'
      },
      {
        prose: 'These are dead ends for the question that matters. They exploit fundamental limits — undecidability, exponential output — not solver inefficiency. Tested under the new solver, every one behaves identically. The walls do not move; a better solver cannot make an unsolvable problem solvable.',
        code: `// lesson: to study performance you need realistic, SOLVABLE problems --
// not adversarial ones, the way a hand-crafted SAT instance defeats any solver.`,
        lang: 'rust'
      }
    ],
    citation: 'Breakers verified on nightly 1.98, old solver and -Znext-solver.',
    eli5: 'It is easy to write tiny programs that make the compiler hang or overflow. But those are like trick questions with no answer — they tell you nothing about how to make the compiler faster on real code.'
  },
  {
    chapterId: 'solver',
    chapterNum: 4,
    chapterTitle: 'The solver underneath',
    title: 'Default auto traits, and the cost question',
    gesture: 'The plan adds an implicit auto-trait bound to every type. The only question is what that costs.',
    body: `The mechanism chosen for "this value must not be dropped synchronously" is a **default auto trait**: an auto trait (like Send, implemented structurally for every type) that is *also* bounded implicitly on every generic parameter, the way Sized already is. The compiler gate is -Zexperimental-default-bounds; in this tree it pulls in four placeholder traits, DefaultTrait1 through DefaultTrait4.

Why it stalled is now concrete: auto-trait membership is the solver's most pervasive recursion (it walks every field of every type), and making it a *default* bound fires that recursion on essentially every bound in every crate. On the old solver that is a non-starter; it wants the new solver and coinduction first. So the live engineering question is simply: **how much does each default auto trait actually cost at compile time?** That is answerable — and the rest of this book answers it.`,
    citation: 'rust-lang/rust#138781; -Zexperimental-default-bounds; TyCtxt::default_traits().',
    eli5: 'The fix is to put an invisible extra requirement on every type. That is conceptually clean but potentially expensive, because the compiler now has to check that extra requirement almost everywhere. The question is exactly how expensive.'
  },

  // ──────────── Chapter 5 — Measuring the real cost ────────────
  {
    chapterId: 'measure',
    chapterNum: 5,
    chapterTitle: 'Measuring the real cost',
    chapterIntro: 'A contribution-shaped artifact: instead of unsolvable programs, a tool to measure the real blocker — built, tested, and opened as a pull request.',
    title: 'A flag you can sweep',
    gesture: 'Hard-coded at four, the cost-per-trait curve needs one rebuild per data point. Make it a knob.',
    steps: [
      {
        prose: 'The experiment hard-coded four default auto traits, so measuring "cost per trait" meant recompiling rustc for each count. The fix: a pool of up to 16 lang-item traits and a flag selecting how many are active — one build, full sweep.',
        code: `// rustc_middle/src/ty/context.rs
pub fn default_traits(self) -> &'static [LangItem] {
    static POOL: [LangItem; 16] = [ /* DefaultTrait1 .. DefaultTrait16 */ ];
    if self.sess.opts.unstable_opts.experimental_default_bounds {
        let n = self.sess.opts.unstable_opts
            .experimental_default_bounds_count.min(POOL.len());
        &POOL[..n]
    } else { &[] }
}`,
        lang: 'rust'
      },
      {
        prose: 'New flag, default 4 (backwards compatible), max 16, clamped so a count above the pool cannot panic. Four small edits: symbols, lang items, the option, and the selector above.',
        code: `// rustc_session/src/options.rs
experimental_default_bounds_count: usize = (4, parse_number, [TRACKED],
    "number of experimental default auto trait bounds to add, max 16 (default: 4)"),`,
        lang: 'rust'
      }
    ],
    eli5: 'To measure the cost of N invisible requirements, you want to dial N up and down freely. So the first contribution is a dial: a compiler flag that picks how many of these traits are switched on.'
  },
  {
    chapterId: 'measure',
    chapterNum: 5,
    chapterTitle: 'Measuring the real cost',
    title: 'The cost is linear',
    gesture: 'Each default auto trait adds a flat, predictable slice of compile time — no cliff.',
    steps: [
      {
        prose: 'Sweeping the flag over a worst case (2000 distinct, uncached generic bounds) on a stage1 build gives a clean curve. Each trait costs roughly the same; the total scales linearly with the count.',
        code: `N traits   compile   delta vs off
0 (off)    0.65s     --
4          0.74s     +14%
7          0.80s     +23%
16         1.03s     +58%
~ +3.3% compile time per default auto trait`,
        lang: 'text'
      },
      {
        prose: 'This is the decision-relevant number. Async drop realistically needs one or two such traits (about +3 to +7 percent), not sixteen. The cost is a flat tax per bound, not a blow-up — and this is the worst case; real crates reuse types and pay less.',
        code: `1-2 default auto traits  ~ +3-7%
the experiment's 4       ~ +14%
a hypothetical 16        ~ +58%`,
        lang: 'text'
      }
    ],
    citation: 'Measured on a modified stage1 rustc (aarch64-apple-darwin), best-of-3 wall-clock.',
    eli5: 'Turning on each extra invisible requirement adds about the same small amount of compile time — and only a couple are actually needed. So the feared cost is modest and predictable, not a sudden collapse.'
  },
  {
    chapterId: 'measure',
    chapterNum: 5,
    chapterTitle: 'Measuring the real cost',
    title: 'Tested',
    gesture: 'A measurement tool is only trustworthy if its behavior is pinned by tests.',
    steps: [
      {
        prose: 'Two UI tests pin the semantics. Gating: a type that opts out of only the 7th default trait is accepted when 4 are active and rejected when 7 are. Same code, same type — the flag flips trait 7 from inactive to active.',
        code: `struct OptOut7;
impl !Da7 for OptOut7 {}     // auto-implements Da1..=Da6; not Da7
fn needs<T>(_: T) {}
fn main() {
    needs(OptOut7);
    //[count7]~^ ERROR the trait bound OptOut7: Da7 is not satisfied
}`,
        lang: 'rust'
      },
      {
        prose: 'Clamp safety: asking for 200 default traits must clamp to 16 with no internal compiler error, and trait 16 must still be active under the clamp. Writing the tests also caught a real subtlety — the no_core scaffold trips the private_bounds lint, handled with a scoped allow.',
        code: `//@ compile-flags: -Zexperimental-default-bounds -Zexperimental-default-bounds-count=200
// OptOut16 must be rejected on Da16 -> proves clamp-to-16, no out-of-bounds panic`,
        lang: 'rust'
      }
    ],
    eli5: 'The dial comes with tests proving it actually selects the right number of requirements, and that turning it past its maximum is safe rather than crashing the compiler.'
  },
  {
    chapterId: 'measure',
    chapterNum: 5,
    chapterTitle: 'Measuring the real cost',
    title: 'The artifact',
    tldr: 'The flag-configurable default-auto-trait count, built, tested, and opened as a PR.',
    gesture: 'The research ends where contributions begin: a reviewable pull request.',
    body: `The change — pool of 16, the count flag, the clamp, and both tests — is a single commit, eight files, plus-203 minus-6, rebased cleanly onto current rust-lang/rust and opened as a pull request on the fork:

**[AndyGauge/rust#2 — Make experimental default auto trait count configurable](https://github.com/AndyGauge/rust/pull/2)**

It is intentionally small and experiment-scoped: it does not change default behavior (the bare flag still yields four traits), and it turns the cost question from "rebuild rustc per data point" into a one-build sweep. That is the shape of a useful contribution to a stalled feature — not solving the whole type-system problem, but measuring the exact thing that blocks it.

The next chapter takes that dial to the rustc-perf async benchmark itself, on Linux with deterministic instruction counts — and the answer corrects what a stopwatch suggested.`,
    citation: 'PR: AndyGauge/rust#2. Companion harness and results: break-rust/async-drop-perf/.',
    link: 'https://github.com/AndyGauge/rust/pull/2',
    eli5: 'The whole investigation lands as one tidy, tested pull request: a compiler dial that lets the Rust team measure, in a single build, exactly how costly the blocking feature is — which is the most useful thing an outsider could hand them.'
  },

  // ──────────── Chapter 6 — Does it bite in practice? ────────────
  {
    chapterId: 'practice',
    chapterNum: 6,
    chapterTitle: 'Does it bite in practice?',
    chapterIntro: 'Wall-clock on a fast Mac suggested the async benchmark was free. Deterministic instruction counts in a Linux container said otherwise — and a real library would not compile at all. This is where the rigorous measurement overturns the convenient one.',
    title: 'Wall-clock lied: the benchmark does pay',
    tldr: 'Under deterministic instruction counts the concrete async benchmark costs +22% at 16 traits — a stopwatch just could not resolve it.',
    gesture: 'On a stopwatch the async benchmark looked free. Counting instructions tells the truth.',
    body: `The rustc-perf async benchmark, await-call-tree, is seven concrete async fns nesting about 2000 coroutine types. It compiled in 0.06s flat across every count. On a stopwatch that reads as **zero cost** — but 0.06s is far too fast for wall-clock to resolve a difference.

Rebuilt in a Linux container and measured with **Cachegrind** (deterministic instruction counts — no hardware counters needed, so it works where rustc-perf's perf metric cannot), the cost is real: **+22.5%, about +1.4% per default auto trait**. Concrete async is *not* free; the cost was simply below the stopwatch's resolution. The bounds still land on each async fn's opaque return type, and proving them walks the coroutine witness.`,
    steps: [
      {
        prose: 'Same source, two instruments. The stopwatch sees nothing; the instruction counter sees a clean +22.5%.',
        code: `await-call-tree         instructions     wall-clock
0 (off)                 208.3 M          0.06s
count = 16              255.2 M (+22.5%) 0.06s`,
        lang: 'text'
      }
    ],
    citation: 'Cachegrind Ir, Linux arm64 stage1 with the 16 lang items added to core::marker; RESULTS-linux-cachegrind.md.',
    eli5: 'A stopwatch said the feature was free on the async benchmark. A precise instruction counter said it adds about 1.4% per trait. The stopwatch was just too coarse to see it — which is exactly why the precise tool was worth building.'
  },
  {
    chapterId: 'practice',
    chapterNum: 6,
    chapterTitle: 'Does it bite in practice?',
    title: 'Two metrics, two truths',
    tldr: 'Generic async: +23% in instructions but only +5% on the clock — codegen dominates latency.',
    gesture: 'The same compile is +23% in instructions and +5% on the clock. Both are right.',
    body: `A generic async combinator instantiated 800 times over distinct futures — the shape of a tower or futures middleware stack — measured both ways. The split is the lesson.

The flag adds **front-end** work, trait-solving, so *instructions* rise about +1.4% per trait, +23% at sixteen. But *wall-clock* barely moves, because codegen and LLVM — untouched by the flag, and run in parallel — dominate latency. **Instructions measure CPU and energy; wall-clock measures the wait.** Both are honest; they answer different questions. For the one or two default traits async drop would actually need, that is a couple percent of front-end instructions and a fraction of a percent of wall-time.`,
    steps: [
      {
        prose: 'Generic async, 800 instantiations, both metrics side by side:',
        code: `N traits   instructions      wall-clock
0 (off)    52.99 B           7.02s
4          55.64 B  (+5%)    7.34s (+5%)
16         65.22 B  (+23%)   7.36s (+5%)`,
        lang: 'text'
      }
    ],
    citation: 'Generic async combinators (800 instantiations); Cachegrind Ir + wall-clock best-of-3, modified stage1.',
    eli5: 'Counting the compiler\'s work, the feature adds about a quarter more on heavily-generic async code. But the time you actually wait barely changes, because the part that grew is a small slice of a compile dominated by code generation. Two true numbers, measuring two different things.'
  },
  {
    chapterId: 'practice',
    chapterNum: 6,
    chapterTitle: 'Does it bite in practice?',
    title: 'The whole standard library, across the dial',
    tldr: 'std compiles clean at every count; building it from source goes from 41s at one trait to 1m50s at sixteen.',
    gesture: 'The realest code there is — all of std — tuned across 1, 2, 4, 7, 16.',
    body: `Microbenchmarks are one thing; the standard library is the realest generic code in the ecosystem. After the specialization fix, **std builds clean at every count**, so the only thing the dial changes is time. Building std from source (core + alloc + std + compiler-builtins, libc, hashbrown, std_detect, proc_macro) at each count:`,
    steps: [
      {
        prose: 'Fresh build each time, from cargo\'s own timing:',
        code: `default traits   build std from source
1                41s
2                45s
4                50s
7                1m 04s
16               1m 50s`,
        lang: 'text'
      }
    ],
    citation: 'build-std=std on the Linux stage1, fresh target each run; 0 errors at every count.',
    eli5: 'Compiling the entire standard library with the feature dialed up does take longer — roughly two and a half times as long at the extreme of sixteen invisible requirements as at one. But every build succeeded, and the one or two requirements async drop would actually use sit near the cheap end of that range. The dial is real and smooth, not a wall.'
  },
  {
    chapterId: 'practice',
    chapterNum: 6,
    chapterTitle: 'Does it bite in practice?',
    title: 'The real gate is migration, not minutes',
    tldr: 'A real library (futures-util) does not even compile with the flag — 4334 errors. The blocker is ecosystem migration.',
    gesture: 'Point the flag at a real library and it does not compile at all.',
    body: `So far, single crates. The honest test is a real one. Recompiling **futures-util** — the workhorse generic async library — with the flag produces not a slowdown but a wall of errors: default bounds attach to **associated-type projections** the library cannot satisfy without source-level relaxations (a "maybe" form of the bound).

So on a real generic library, default auto traits are a **breaking change requiring ecosystem migration** — which is exactly why the experiment ships relaxation syntax alongside the bounds. That reframes the whole cost question. The compile-time tax is real but modest — a few percent per trait, and only one or two traits are needed. The hard gate is not minutes of compile time; it is that **real libraries need source changes to compile under default bounds at all.** That, not codegen and not raw cost, is what the type-system work still has to solve before async drop can land.`,
    steps: [
      {
        prose: 'futures-util, recompiled with the flag at count 4:',
        code: `error: could not compile futures-util due to 4334 previous errors
  the unstable trait core::marker::DefaultTrait1
  is not implemented for <St as TryStream>::Ok`,
        lang: 'text'
      },
      {
        prose: 'Pulling every thread together — deterministic instruction counts, and the one workload that would not build:',
        code: `workload                        per-trait   at 16 traits
sync, trait-solving-dominated   ~ +5%       +80%  instr
concrete async                  ~ +1.4%     +22%  instr
generic async                   ~ +1.4%     +23%  instr / +5% wall
real generic library            --          does not compile`,
        lang: 'text'
      }
    ],
    citation: 'futures-util 0.3.32 via cargo rustc; Cachegrind for the rest. Full data: realcrate/RESULTS-linux-cachegrind.md.',
    eli5: 'The biggest surprise was not how slow the feature is — it is a few percent — but that a real, widely-used async library does not compile with it switched on, throwing thousands of errors. The true obstacle is that the whole ecosystem would need code changes, which is why the hard part lives in the type system, not the stopwatch.'
  },

  // ──────────── Chapter 7 — So what do you actually do? ────────────
  {
    chapterId: 'sowhat',
    chapterNum: 7,
    chapterTitle: 'So what do you actually do?',
    chapterIntro: 'Perf data and experiments are not a conclusion. The cost is modest; the 4334-error wall looks like the opposite. This chapter separates the mirage from the work and names the concrete moves that would push async drop forward.',
    title: 'The 4334 errors are a mirage',
    tldr: 'You do not write 4334 impls. Compiled uniformly, core needs one compiler fix — and then it builds clean. The wall was a flagged-vs-unflagged boundary artifact.',
    gesture: 'It is not 4334 fixes. Compile core uniformly: sixteen errors, all one kind — and one compiler condition takes it to zero.',
    body: `First, the mental model. Auto traits are **never implemented by hand** — like Send, they apply structurally to every type. So "4334 implementations" is not the shape of the work at all.

The errors came from flagging **one** crate (futures-util) while its dependencies and the standard library were compiled **without** the flag. Their associated types — TryStream::Ok and the like — never carried the default bound, so futures-util could not satisfy what it now required. Compile the trait that *defines* the associated type **with** the flag, and the projection is satisfied automatically — no annotation, no impl:`,
    steps: [
      {
        prose: 'A trait, its associated type, and a generic projection over it — all compiled with the flag in one crate. This is the exact futures-util pattern, and it compiles clean:',
        code: `trait Stream { type Item; }
fn forward<S: Stream>(_x: S::Item) {}   // requires S::Item: DefaultTrait1..N
struct MyStream;
impl Stream for MyStream { type Item = u32; }
fn main() { forward::<MyStream>(0u32); }
// EXIT=0 — Stream::Item carries the bound because Stream was flag-compiled.`,
        lang: 'rust'
      },
      {
        prose: 'And the proof at scale. Recompile core ITSELF with the flag applied uniformly (so every associated type in core carries the bound). The 4334 collapses to a single category — and then to nothing, after one compiler fix:',
        code: `futures-util, flag on one crate (deps/std unflagged):  4334 errors  (boundary artifact)
core, flag applied uniformly (build-std):                 16 errors  (4 sites x 4 traits)
   all of the form:  cannot specialize on trait DefaultTraitN
core, after a one-line compiler fix:                        0 errors  -- compiles clean
ALL of std (core+alloc+std+deps), after that same fix:      0 errors  -- counts 4 and 16`,
        lang: 'text'
      },
      {
        prose: 'The fix is principled, not a patch. min_specialization already exempts always-applicable implicit bounds like Sized; default auto traits are exactly that — implicit, empty, on every type. One condition treats them the same:',
        code: `// compiler/rustc_hir_analysis/src/impl_wf_check/min_specialization.rs
if tcx.is_default_trait(trait_ref.def_id)        // <-- added
    || matches!(trait_specialization_kind(tcx, clause),
                Some(TraitSpecializationKind::Marker)) {
    Ok(())   // sound to specialize on: always-applicable, like Sized
}`,
        lang: 'rust'
      }
    ],
    citation: 'Measured and fixed on the modified stage1 (Linux, build-std). The fix is [AndyGauge/rust#3](https://github.com/AndyGauge/rust/pull/3); core compiles clean under the flag after it.',
    link: 'https://github.com/AndyGauge/rust/pull/3',
    eli5: 'Nobody writes 4334 anything. The errors all say the same thing in different places: "this associated type does not carry the new requirement." That is true only because the surrounding code was built the old way. Build everything the new way and they vanish.'
  },
  {
    chapterId: 'sowhat',
    chapterNum: 7,
    chapterTitle: 'So what do you actually do?',
    title: 'What would actually move this',
    tldr: 'Uniform bounds via an edition; measure the real opt-out count; ship a nightly abort-on-sync-drop; land the small PRs.',
    gesture: 'Four concrete moves, in order of leverage.',
    body: `**1. Uniform default bounds, via an edition.** The real fix is what the experiment already plans (#138781): turn the bounds on across std and the ecosystem at once, so associated types carry them automatically and the compiler propagates — no hand-annotation.

**2. Size the migration cost (compile-only).** Building **core** with the flag (uniformly) yielded **16 errors, all one category**: min_specialization could not specialize on the new auto traits, at four sites. A one-line compiler change ([AndyGauge/rust#3](https://github.com/AndyGauge/rust/pull/3)) exempts them, and after it core — then all of std and its dependencies — compiles clean under the flag (counts 4 and 16). Two caveats that matter as much as the result: these are **empty placeholder** traits, so this is a *compile-time* result, not a soundness one; and a real default trait would still need targeted relaxations (a "maybe" bound, like ?Sized) for the types that must opt out. What this rules out is one specific fear — that the standard library would need pervasive source changes just to compile under default bounds. It does not show the feature works.

**3. Unblock experimentation now.** niko matsakis' nightly mode that aborts on a sync drop of an async-drop type is sound enough to let people try AsyncDrop in real code today, without waiting for the uniform-bounds migration. Shortest path to ecosystem feedback.

**4. Land the small PRs.** Two are already open on the fork: the flag-configurable count ([AndyGauge/rust#2](https://github.com/AndyGauge/rust/pull/2)), and the core support plus specialization fix that makes core compile under the flag ([AndyGauge/rust#3](https://github.com/AndyGauge/rust/pull/3)). The unions gap from chapter 2 is a third, self-contained compiler fix. None of them wait on the type-system work.`,
    citation: 'Synthesis of rust-lang/rust#138781, compiler-team#727, and the rust-lang Zulip thread (2026).',
    eli5: 'The path is not mysterious: turn the requirement on everywhere at once (an edition), measure the handful of places that must opt out, ship a nightly "panic if you misuse it" mode so people can try it, and land the small fixes that do not depend on any of that.'
  },
  {
    chapterId: 'sowhat',
    chapterNum: 7,
    chapterTitle: 'So what do you actually do?',
    title: 'What this work does and does not show',
    tldr: 'Shown: placeholder cost is modest and std builds clean, on the old solver. Not shown: soundness, the sync-drop hazard, the new solver, a real trait, third-party crates.',
    gesture: 'A blunt ledger, so nothing here is taken for more than it is.',
    body: `The results in this chapter are easy to over-read — this book did, in earlier drafts. So, plainly: the measurements are real and reproducible, but they answer a *narrow* question (compile cost of a placeholder mechanism), not the central one (soundness).`,
    steps: [
      {
        prose: 'The honest ledger:',
        code: `SHOWN  (narrow, and encouraging on its own terms)
  - placeholder default-bound cost is modest and linear (~+1.4% / trait, async)
  - std (core + alloc + std + deps) compiles clean under placeholder bounds,
    after one specialization fix
  - the "4334 errors" were a flagged-vs-unflagged boundary artifact
  - ALL of the above used EMPTY placeholder traits, on the OLD solver

NOT SHOWN  (the hard, unfinished parts that actually block stabilization)
  - soundness: preventing or even detecting the sync-drop hazard --
    an async-drop value dropped in sync code, with its cleanup silently skipped
  - a REAL default auto trait that encodes async-drop-ness (we used empty markers)
  - anything about the NEW trait solver (the stated prerequisite, still unfinished)
  - third-party libraries (only std, which we could rebuild, was tested)`,
        lang: 'text'
      }
    ],
    citation: 'The cost side is measured; the soundness side is untouched. Weigh the two accordingly.',
    eli5: 'A two-column honesty check. The left column is what we actually demonstrated, and it is modest. The right column is everything that still has to be solved for the feature to ship — including the silent-cleanup-loss problem — and none of it was solved here. If you remember one thing from this chapter, remember the right column is the longer one.'
  },
  {
    chapterId: 'sowhat',
    chapterNum: 7,
    chapterTitle: 'So what do you actually do?',
    title: 'Where that leaves async drop',
    tldr: 'We measured the cheap half of one blocker (compile cost) and found it manageable. The hard half — soundness for the sync-drop case — is untouched.',
    gesture: 'One objection weakened. The real blocker untouched.',
    body: `Pull it together, carefully, because it is easy to overstate. What this work measured is one dimension — compile-time cost — of one mechanism (default auto traits), using **empty placeholder traits**, on the **old** solver. On that narrow question the news is genuinely good: the cost is modest and linear, std builds clean after a single specialization fix, and the 4334-error wall turned out to be a flagged-vs-unflagged boundary artifact. That is worth knowing, because cost was a stated reason the effort stalled. It removes one objection.

It is not the hard part. The hard part is **soundness**: making the type system prevent — or even just detect — an async-drop value being dropped in synchronous code, where its cleanup cannot run and is silently skipped (chapter 2 showed this happening, with no error). That problem is unsolved here. The placeholders enforce nothing; the real default auto trait that would encode async-drop-ness is unbuilt; the new trait solver it depends on is unfinished; and nothing was shown about third-party libraries.

So the honest summary is small. The cheap half of one of several blockers is cheaper than feared. That is a real but narrow result. It does not mean async drop is close, and this book should not leave you thinking it is.`,
    citation: 'A narrow measurement, not a verdict on the feature.',
    eli5: 'Be reserved about this. The pleasant surprise is only that one specific cost — compiling code with the extra requirement switched on — is smaller than people worried. The genuinely hard problem, stopping you from losing async cleanup when a value is discarded in ordinary synchronous code, is not solved here and is not close. We checked the easy half of one of the locks on the door; the hard locks are untouched.'
  },

  // ──────────── Chapter 8 — The future the teams intend ────────────
  {
    chapterId: 'future',
    chapterNum: 8,
    chapterTitle: 'The future the teams intend',
    chapterIntro: 'Everything so far has been measurement and mechanism. This chapter steps back to the public record — the RFCs, the major-change proposal, the tracking issue, and the design posts — to ask what the teams actually intend for async drop, where that intent is settled, and where it is still an open argument.',
    title: 'Two roads, one of them not yet chosen',
    tldr: 'There are two live designs: the in-tree AsyncDrop experiment (MCP 727) and boats’ poll_cancel-plus-linear-types alternative. The team has approved the first as an experiment, not as the answer.',
    gesture: 'The team approved an experiment to find out — not a feature it has committed to ship.',
    body: `It is tempting to read an unstable feature as "the decided design, not finished yet." For async drop that reading is wrong, and the public record is explicit about it. There are two substantially different visions on the table.

The first is the in-tree experiment: an [AsyncDrop](https://github.com/rust-lang/rust/issues/126482) trait that mirrors Drop with an async fn drop, plus compiler-generated "async drop glue" that runs at scope exit. This is what chapters 2 through 7 measured. It exists in the compiler today behind an incomplete-feature gate.

The second is [withoutboats’ alternative](https://without.boats/blog/asynchronous-clean-up/): that async destructors are the wrong shape for Rust, and that what is actually needed is asynchronous *cancellation* (a poll_cancel on futures) together with a do...final control-flow construct and, underneath both, linear types. In this view AsyncDrop-as-a-trait is treating a symptom.

What matters for "what is intended" is that the team has not chosen between them. The compiler-team major change proposal that authorizes the in-tree work, [MCP 727](https://github.com/rust-lang/compiler-team/issues/727), is scoped as *low-level components* and is labelled major-change-accepted — accepted to be built and learned from, with surface syntax and the binding type-system rules explicitly deferred. That is the honest status: an approved experiment, not a ratified feature.`,
    citation: 'rust-lang/rust#126482 (tracking, incomplete); rust-lang/compiler-team#727 (MCP, major-change-accepted); without.boats/blog/asynchronous-clean-up.',
    link: 'https://github.com/rust-lang/compiler-team/issues/727',
    eli5: 'Rust’s teams have two competing ideas for how async cleanup should work, and they have not picked one. The version in the compiler today was approved as an experiment to learn from — a way to find out if the idea works — not as a final decision to ship it.'
  },
  {
    chapterId: 'future',
    chapterNum: 8,
    chapterTitle: 'The future the teams intend',
    title: 'What the experiment actually commits to',
    tldr: 'MCP 727 lists six low-level components. Surface syntax and the binding bounds are named non-goals — deferred until the experiment teaches the team what is right.',
    gesture: 'Six plumbing pieces, approved. The visible feature on top of them, deliberately not.',
    body: `The major change proposal is unusually precise about scope, which makes it the best single statement of intent. It approves six low-level components, and just as importantly it names what it is *not* deciding yet.

The deferral is the part worth dwelling on. Surface syntax for making async drops visible to a reader — the let async / await-block ideas — is explicitly not provided. The binding type-system bounds are postponed pending the experiment. So the default-auto-traits work this book measured (component six) is infrastructure for a decision that has not been made, not the decision itself. That is exactly why chapter 7 insisted the placeholders "enforce nothing."`,
    steps: [
      {
        prose: 'The six components MCP 727 authorizes, and the two it explicitly defers:',
        code: `AUTHORIZED (low-level components):
  1. AsyncDrop trait            core trait carrying the async cleanup
  2. Async drop glue            generated for structs, enums, coroutines
  3. Scope-end async drop       running cleanup, with yields, at scope exit
  4. Panic suspension protocol  handling unwind during async cleanup
  5. Forgettable trait          basis for types that cannot be leaked
  6. Default bounds, auto traits experimental Send-tracking mechanism
                                (THIS is what chapters 5-7 measured)

EXPLICIT NON-GOALS (deferred):
  - Surface syntax (let async, await blocks): NOT provided
  - The binding type-system bounds: postponed pending the experiment

Goal statement: components "must be sufficient for enabling
implementation of a working and sound library for scoped tasks
and/or structured concurrency."`,
        lang: 'text'
      }
    ],
    citation: 'rust-lang/compiler-team#727, components and non-goals as stated in the accepted MCP. Mentors: traviscross, yoshuawuyts.',
    link: 'https://github.com/rust-lang/compiler-team/issues/727',
    eli5: 'The approved plan is a list of six plumbing pieces inside the compiler. The parts a programmer would actually see and type — and the strict rules that would make it safe — were deliberately left for later, once the plumbing teaches the team what those should be.'
  },
  {
    chapterId: 'future',
    chapterNum: 8,
    chapterTitle: 'The future the teams intend',
    title: 'The sync-drop hazard, and the exits on the map',
    tldr: 'The roadmap says plainly there is "no solution" yet for sync-dropping an async-drop value. The landed stopgap requires a sync Drop; the long-term ideas (Forgettable, ?Drop, linear types) are unbuilt.',
    gesture: 'The hard problem has a name on the roadmap and the word next to it is "no solution."',
    body: `Chapter 2 showed the hazard concretely: an async-drop value dropped in synchronous code silently skips its async cleanup, with no compiler error. The intended-future record treats this as the central unsolved problem, not a detail.

The async-fundamentals [roadmap](https://rust-lang.github.io/async-fundamentals-initiative/roadmap/async_drop.html) states there is currently "no solution" for preventing a synchronous Drop on an AsyncDrop type, and is candid that even what code *should* do in that case — panic, abort, or block — is unresolved. It notes that preventing it "properly" would mean changing fundamental Rust assumptions, for instance by introducing a ?Drop trait.

What has actually landed is the stopgap this book’s probes hit: as of [PR #142606](https://github.com/rust-lang/rust/pull/142606), an AsyncDrop impl without a matching sync Drop impl is now an error — so there is always *a* destructor to fall back on in sync context. That makes the failure quieter (the wrong cleanup runs) rather than impossible (no cleanup runs). It is a guard rail, not a fix. The real exits being sketched — the Forgettable trait from MCP 727, boats’ unforgettable (!Leak) and undroppable (!Drop) linear types — are all still unbuilt.`,
    citation: 'Roadmap "no solution" / ?Drop: async-fundamentals-initiative. Stopgap: rust-lang/rust#142606 (AsyncDrop without Drop is an error). Linear types: without.boats/blog/asynchronous-clean-up.',
    link: 'https://rust-lang.github.io/async-fundamentals-initiative/roadmap/async_drop.html',
    eli5: 'The scariest problem — losing async cleanup when a value is thrown away in ordinary code — is openly marked unsolved on the official roadmap. The only thing shipped so far is a rule that forces you to also write a normal cleanup, so something runs; it just might be the wrong something.'
  },
  {
    chapterId: 'future',
    chapterNum: 8,
    chapterTitle: 'The future the teams intend',
    title: 'Unions: a checkbox on the tracking issue',
    tldr: 'The tracking issue lists "union types rejecting non-trivially async destructible fields" as intended type-level work. It is a deliberate extension of the settled union rule from RFC 2514 — the cleanest open piece.',
    gesture: 'The union restriction is not a stray FIXME; it is a line item on the official checklist.',
    body: `One open item is small, well-defined, and already written down as intended work — which is why this book keeps returning to it. The [tracking issue](https://github.com/rust-lang/rust/issues/126482) lists, under type-level support, "union types rejecting non-trivially async destructible fields." So the union restriction is sanctioned direction, not a guess.

It extends a rule the language already settled. [RFC 2514](https://rust-lang.github.io/rfcs/2514-union-initialization-and-drop.html) decided that a union field may not have drop glue: a field whose type needs dropping is a hard error unless it is wrapped in ManuallyDrop, which strips the glue and hands the programmer responsibility. A union may still implement Drop itself. The async-drop intent is the natural parallel: a union field must not carry *async* drop glue either.

The probes in this investigation showed where today’s compiler stands against that intent. A bare async-drop field is already impossible — AsyncDrop now requires Drop, Drop conflicts with Copy, and union fields must be Copy-like — so that case is closed transitively. What still slips through is a direct impl AsyncDrop on a union type, which compiles and even runs its async destructor. That gap is the concrete, bounded piece a first contribution could close, against an already-approved direction. It does not advance the hard soundness problem; it shuts one specific door the roadmap intends to be shut.`,
    steps: [
      {
        prose: 'The settled sync rule (RFC 2514) and the intended async parallel (tracking issue), side by side:',
        code: `                       SYNC Drop (settled, RFC 2514)   ASYNC Drop (intended)
union field needs glue   hard error unless ManuallyDrop  same, for async glue
ManuallyDrop<T> field    allowed (you take over)         allowed (same hatch)
impl Drop on the union   allowed                         ??? (open question)
impl AsyncDrop on union  n/a                              compiles today; FIXME
                                                          says: disallow

Status of the async column today (stage1 probe):
  - bare async-drop field   already rejected (Copy/Drop conflict)
  - ManuallyDrop<async> fld  compiles (matches sync hatch)
  - direct impl AsyncDrop    compiles + RUNS async dtor  <- the live hole`,
        lang: 'text'
      }
    ],
    citation: 'Checklist item: rust-lang/rust#126482 ("union types rejecting non-trivially async destructible fields"). Foundation: RFC 2514. FIXME(zetanumbers): tests/ui/async-await/async-drop/async-drop-initial.rs.',
    link: 'https://rust-lang.github.io/rfcs/2514-union-initialization-and-drop.html',
    eli5: 'Unions are a special low-level type. Rust already forbids putting things-that-need-cleanup inside one unless you opt out of automatic cleanup. The async version of that rule is officially on the to-do list, and the one case the compiler still lets through — attaching async cleanup directly to a union — is a small, clearly-sanctioned thing to fix.'
  },
  {
    chapterId: 'future',
    chapterNum: 8,
    chapterTitle: 'The future the teams intend',
    title: 'The dissent, and what "intended" honestly means',
    tldr: 'A prominent voice (boats) argues the whole AsyncDrop-as-trait approach is wrong. "Intended future" here means an approved experiment with an unsettled foundation — not a roadmap to a shipping date.',
    gesture: 'There is no settled destination yet — there is an experiment, and a real argument about whether it is even the right experiment.',
    body: `It would be dishonest to end this chapter implying the in-tree design is the agreed future with only details left. It is not, and the disagreement is substantive and on the record.

Withoutboats — who wrote the first async-destructor proposal, [RFC 2958](https://github.com/rust-lang/rfcs/pull/2958), and later withdrew from that approach — argues that async destructors cannot fit Rust as it stands: they create undroppable values in sync contexts, they make Send-ness of generic destructors intractable, and they put implicit await (and thus implicit cancellation) at points the reader cannot see. His proposed future is different in kind: poll_cancel for semi-cooperative async cancellation, a do...final block for guaranteed cleanup on every exit path, and linear types (!Leak / !Drop) underneath. He is also blunt that, today, "code authors cannot rely on cancellation for soundness" — cleanup is not guaranteed even now.

So "the future the teams intend" resolves to something narrower and more honest than a plan. The compiler team approved an experiment (MCP 727) to build the low-level pieces and learn. The language-level questions — the sync-drop hazard, the binding bounds, the surface syntax, and whether AsyncDrop-as-trait is even the right frame versus poll_cancel and linear types — are open. This investigation contributed one measurement (the cost of one mechanism is modest) and identified one bounded, sanctioned fix (the union hole). Neither settles the direction. The direction is, genuinely, still being argued.`,
    citation: 'Dissent and alternative design: without.boats/blog/asynchronous-clean-up (poll_cancel, do/final, linear types); historical: RFC 2958 (withdrawn). Experiment status: compiler-team#727.',
    link: 'https://without.boats/blog/asynchronous-clean-up/',
    eli5: 'A well-known Rust designer thinks the current approach is the wrong one entirely and has a different plan. So the honest summary is: the teams are running an experiment and having an argument, not following a finished blueprint. This book added a small measurement and found one tidy bug to fix; it did not decide the argument.'
  },

  // ──────────── Chapter 9 — Closing the union hole ────────────
  {
    chapterId: 'union',
    chapterNum: 9,
    chapterTitle: 'Closing the union hole',
    chapterIntro: 'Chapter 8 named the union restriction as the one bounded, sanctioned piece a first contribution could close. This chapter is the walkthrough of actually doing it — the mechanism, the patch, the safety reasoning, the tests, and how to defend it in review. It is written to teach, so that the contribution can be owned and explained, not merely vouched for.',
    title: 'Where a rule like this lives',
    tldr: 'A union has no async drop glue, so impl AsyncDrop for a union is a hole. The fix belongs in coherence — the same check that already validates Drop and AsyncDrop impls.',
    gesture: 'Before writing a line, find the one place the compiler already decides who may implement Drop.',
    body: `The hole is narrow and exact: today you can write impl AsyncDrop for a union, and the compiler accepts it and even runs the async destructor — even though a union has no async drop glue, so in a synchronous context that cleanup is silently skipped. Synchronous Drop on a union is fine and stays fine; only the async case is wrong.

To fix it you first have to know where Rust decides who is allowed to implement these traits. That decision is coherence checking, in compiler/rustc_hir_analysis/src/coherence/builtin.rs. A function called check_trait runs a list of per-trait validators, each keyed to a lang item. Two lines of that list matter here: Drop and AsyncDrop are wired to the *same* validator, visit_implementation_of_drop. So the place that already says "a destructor may only be implemented for a local struct, enum, or union" is exactly the place to add "...but async destructors may not be implemented for unions."

The one subtlety is that the shared validator needs to know *which* of the two traits it is currently checking. It does: the Checker struct carries trait_def_id, the def-id of the trait being implemented. That is the hook the new rule uses to fire for AsyncDrop only, leaving sync Drop untouched.`,
    steps: [
      {
        prose: 'The existing wiring (coherence/builtin.rs). Note the two checks sharing one validator, and that the Checker remembers which trait it is checking:',
        code: `pub(super) fn check_trait<'tcx>(...) -> Result<(), ErrorGuaranteed> {
    let lang_items = tcx.lang_items();
    let checker = Checker { tcx, trait_def_id, impl_def_id, impl_header };
    checker.check(lang_items.drop_trait(), visit_implementation_of_drop)?;
    checker.check(lang_items.async_drop_trait(), visit_implementation_of_drop)?;  // same fn
    checker.check(lang_items.copy_trait(), visit_implementation_of_copy)?;
    ...
}

// The validator only runs if the impl's trait matches the key:
impl<'tcx> Checker<'tcx> {
    fn check(&self, trait_def_id: Option<DefId>, f: ...) -> ... {
        if Some(self.trait_def_id) == trait_def_id { f(self) } else { Ok(()) }
    }
}`,
        lang: 'rust'
      }
    ],
    citation: 'Hook: compiler/rustc_hir_analysis/src/coherence/builtin.rs, fn check_trait / visit_implementation_of_drop. Both Drop and AsyncDrop route through the same validator.',
    link: 'https://github.com/AndyGauge/rust/pull/4/files',
    eli5: 'There is one room in the compiler where it checks "are you even allowed to write this kind of destructor?" Both normal and async destructors are checked in that same room, and the room already knows which kind it is looking at. So that is where we add the one new rule, instead of inventing a new place.'
  },
  {
    chapterId: 'union',
    chapterNum: 9,
    chapterTitle: 'Closing the union hole',
    title: 'The change, line by line',
    tldr: 'In the local-ADT arm, if the type is a union and the trait is AsyncDrop, emit a new error instead of accepting. Plus one new diagnostic struct.',
    gesture: 'Eleven lines of logic and one diagnostic. The smallness is the point.',
    body: `The validator already matches on the self type. Its first arm handles the normal, valid case: a local ADT (struct, enum, or union) — and simply returns Ok. The whole change is to look, inside that arm, for the one combination we want to forbid: the self type is a union and the trait being implemented is AsyncDrop. Everything else in the arm is unchanged, so sync Drop on a union still returns Ok exactly as before.

Two details are worth understanding so you can defend them. First, def.is_union() asks the ADT whether it is a union — a struct or enum sails past. Second, the comparison Some(checker.trait_def_id) == tcx.lang_items().async_drop_trait() is how the shared validator distinguishes AsyncDrop from Drop: trait_def_id is the trait this impl is for, and async_drop_trait() is the known lang item. When the validator runs for a sync Drop impl, that comparison is false, so the new branch never fires.

The error itself is a standard derive(Diagnostic) struct. The message states the rule; the note explains the hazard (no async drop glue, cleanup could be silently skipped); the help points at the allowed alternative (implement synchronous Drop). The span is the impl's self-type, so the underline lands on the union name.`,
    steps: [
      {
        prose: 'The diff in coherence/builtin.rs — the previously one-line Ok arm, expanded:',
        code: `-        ty::Adt(def, _) if def.did().is_local() => return Ok(()),
+        ty::Adt(def, _) if def.did().is_local() => {
+            // \`AsyncDrop\` may not be implemented for unions: a union has no async
+            // drop glue, so dropping it in a synchronous context would silently skip
+            // the async cleanup. Synchronous \`Drop\` on a union remains allowed.
+            if def.is_union() && Some(checker.trait_def_id) == tcx.lang_items().async_drop_trait() {
+                let impl_ = tcx.hir_expect_item(impl_did).expect_impl();
+                return Err(tcx
+                    .dcx()
+                    .emit_err(errors::AsyncDropOnUnion { span: impl_.self_ty.span }));
+            }
+            return Ok(());
+        }`,
        lang: 'diff'
      },
      {
        prose: 'The new diagnostic in errors.rs:',
        code: `#[derive(Diagnostic)]
#[diag("the \`AsyncDrop\` trait may not be implemented for unions")]
#[note("a union has no async drop glue, so its async cleanup could be silently skipped")]
#[help("implement the synchronous \`Drop\` trait instead")]
pub(crate) struct AsyncDropOnUnion {
    #[primary_span]
    #[label("union with an \`AsyncDrop\` implementation")]
    pub span: Span,
}`,
        lang: 'rust'
      }
    ],
    citation: 'AndyGauge/rust#4. Files: coherence/builtin.rs (logic), errors.rs (diagnostic).',
    link: 'https://github.com/AndyGauge/rust/pull/4',
    eli5: 'The compiler already had a line that said "a local type? fine, allow it." We replaced that single line with a short block that says "a local type? fine — unless it is a union and you are trying to give it async cleanup, in which case here is a clear error." Plus a small template for the error message.'
  },
  {
    chapterId: 'union',
    chapterNum: 9,
    chapterTitle: 'Closing the union hole',
    title: 'Why it cannot break stable code',
    tldr: 'The rule is behind the incomplete async_drop feature and only ever rejects. The worst case is a false positive — a compile error, never unsoundness.',
    gesture: 'A change that can only refuse is the safe kind. Refusing too much is a bug you can see; allowing too much is one you cannot.',
    body: `This is the safety argument to have ready, because it is genuinely strong and it is the first thing a careful reviewer weighs.

The change can only matter to code that opts into the async_drop feature gate, which is marked incomplete. No stable program reaches the new branch, because no stable program can name AsyncDrop. So the blast radius is bounded to an already-unstable, in-progress feature.

Within that radius, the change only ever turns previously-accepted code into an error. It never makes rejected code compile, never alters what generated code does, never relaxes a check. The worst failure mode is therefore a false positive: rejecting some union impl that should have been allowed. That is a visible compile error, not silent misbehaviour and not undefined behaviour. Compare the opposite direction — a change that wrongly *accepts* something — which is how real unsoundness ships. This change is structurally on the safe side of that line.

The remaining worry is over-rejection, so it is worth checking against cases that must still compile and cases that must now fail. That is what the probes below confirm: generic unions are caught, the absence of a sync Drop does not produce a confusing double error, and — the one that matters most — plain synchronous Drop on a union still compiles untouched.`,
    steps: [
      {
        prose: 'Probes run against the freshly built stage1 compiler:',
        code: `Edge 1  generic union: union U<T: Copy> { a: T }, impl AsyncDrop for U<T>
        => error: the \`AsyncDrop\` trait may not be implemented for unions   (caught)

Edge 2  union with AsyncDrop but NO sync Drop
        => single clean error (no confusing double-report)

Edge 3  REGRESSION GUARD — plain sync Drop on a union:
            union U { a: i32, b: u32 }
            impl Drop for U { fn drop(&mut self) {} }
        => EXIT 0, compiles                                              (unchanged)`,
        lang: 'text'
      }
    ],
    citation: 'Feature gate: async_drop (incomplete). Direction-of-change argument: a rejection-only check cannot introduce unsoundness, only false positives.',
    eli5: 'The new rule can only ever say "no." It can never accidentally say "yes" to something dangerous. The only mistake it could make is being too strict, which shows up immediately as an error message you can argue with — not as a silent crash later. And we checked that ordinary union cleanup, the thing that should keep working, still works.'
  },
  {
    chapterId: 'union',
    chapterNum: 9,
    chapterTitle: 'Closing the union hole',
    title: 'The tests, and the miri subtree',
    tldr: 'A new UI test asserts the error; an old run-pass test loses its now-illegal case; miri’s mirror needs the same edit. The miri changes are fixtures only — and the suite could not be run locally.',
    gesture: 'The honest part: what was tested, what was only reasoned about, and why miri needs care.',
    body: `Three test surfaces had to move together. First, a new compiletest UI test, tests/ui/async-await/async-drop/union.rs, that implements AsyncDrop for a union and asserts the new error with a //~ ERROR annotation; the expected output is generated by running the test with --bless and then reviewing the diff. The same test also implements sync Drop on a union and expects no error, documenting the asymmetry.

Second, the existing run-pass test async-drop-initial.rs contained an AsyncUnion that this change makes illegal — exactly the FIXME it resolves. That case (and its line of expected stdout) is removed, so the test goes back to green.

Third, and this is the part to be careful and honest about: miri keeps a mirror of that test, and a comment at the top of the rustc test explicitly says to keep the two in sync. miri is a *subtree*, not ordinary in-tree code — it has its own upstream repository. The edits made here are purely test fixtures: a deleted case in async-drop.rs and one removed line from each of its three expected-output files. No miri engine or interpreter code was touched, which is the category reviewers consider fragile. But the miri suite could not be executed in this environment — its bootstrap insisted on downloading a toolchain that failed checksum verification — so the claim "the remaining miri test still passes" is reasoning (the deleted case was the last independent step; the surviving output is unchanged in content and order), not a local run. That gap is stated plainly rather than papered over; CI is where it would be confirmed.`,
    steps: [
      {
        prose: 'The new UI test (abbreviated) and the miri fixture diffstat:',
        code: `// tests/ui/async-await/async-drop/union.rs
union U { a: i32, b: u32 }
impl Drop for U { fn drop(&mut self) {} }          // allowed
impl AsyncDrop for U {
    //~^ ERROR the \`AsyncDrop\` trait may not be implemented for unions
    async fn drop(self: Pin<&mut Self>) {}
}

miri fixture changes (NO engine code):
  src/tools/miri/tests/pass/async-drop.rs                  | 21 ----  (deleted case)
  src/tools/miri/tests/pass/async-drop.stack.stdout        |  1 -
  src/tools/miri/tests/pass/async-drop.tree.stdout         |  1 -
  src/tools/miri/tests/pass/async-drop.tree_implicit_writes.stdout | 1 -`,
        lang: 'text'
      }
    ],
    citation: 'UI suite tests/ui/async-await/async-drop: 31 passing at stage 1. miri: fixtures edited, suite not run locally (toolchain download failed verification).',
    link: 'https://github.com/AndyGauge/rust/pull/4/files',
    eli5: 'We added a test proving the new error appears, removed an old test that is now intentionally illegal, and made the matching edit in miri’s copy of that test. The miri edits only delete a no-longer-valid example — they do not touch miri’s delicate inner machinery. We could not run miri here, so we say so instead of pretending we did.'
  },
  {
    chapterId: 'union',
    chapterNum: 9,
    chapterTitle: 'Closing the union hole',
    title: 'Answering a reviewer',
    tldr: 'The questions a maintainer will actually ask, with answers you can give in your own voice — including the one genuinely open design choice.',
    gesture: 'Owning a change means being able to answer for it without the tool that wrote it.',
    body: `A contribution is only safe to stand behind if you can defend it yourself. Here are the questions a rustc reviewer is likely to raise and the substance of the answers, so the words can be yours.

The one honest soft spot is placement and shape. The tracking issue phrases the task as rejecting async-destructible *fields*, while this patch rejects the *impl*. The reason is empirical, not a shortcut: bare async-drop fields are already impossible (AsyncDrop requires Drop, Drop excludes Copy, union fields must be Copy-like), so a field check would be dead code today, whereas the direct impl is the case that actually slips through. A reviewer might still prefer the field framing, a different file, or both checks; that is a real design conversation, and the PR description flags it openly rather than hiding it.`,
    steps: [
      {
        prose: 'Likely review questions and answers:',
        code: `Q: Why coherence/builtin.rs and not check/check.rs (where check_union_fields lives)?
A: Because we are rejecting the IMPL, and impl validity for Drop/AsyncDrop already
   lives in visit_implementation_of_drop. check_union_fields rejects FIELDS that
   need glue; that path is already satisfied transitively (see below).

Q: Aren't async-drop union fields the real target?
A: They cannot exist today: AsyncDrop requires a Drop impl, Drop conflicts with
   Copy, and union fields must be Copy-like. So a field-level check would never
   fire. The live hole is a direct impl AsyncDrop on the union.

Q: Why is rejecting (not supporting) async drop on unions correct?
A: A union has no async drop glue and the compiler can't know the active field;
   in sync context the async cleanup is silently skipped. Sync Drop on a union is
   the supported, deterministic destructor and stays allowed. Matches the FIXME
   and the tracking-issue item.

Q: Can this affect stable code?
A: No. Gated behind the incomplete async_drop feature; rejection-only; worst case
   is a false positive (a compile error), never unsoundness.

Q: Did you run miri?
A: No — fixtures only, no engine code; the suite didn't run locally (toolchain
   download failed verification). CI will confirm. Honest about the gap.`,
        lang: 'text'
      }
    ],
    citation: 'PR with full diff and the open design question stated for review: AndyGauge/rust#4. Related: FIXME(zetanumbers); tracking issue rust-lang/rust#126482.',
    link: 'https://github.com/AndyGauge/rust/pull/4',
    eli5: 'This page is a cheat-sheet of the questions a Rust maintainer would ask and the real answers — so you can defend the change in your own words. It also admits the one genuinely open choice (reject the whole impl, as done, versus reject the fields) instead of pretending there is only one right answer.'
  },

  // ──────────── Chapter 10 — The dependency you can't resolve ────────────
  {
    chapterId: 'wall',
    chapterNum: 10,
    chapterTitle: "The dependency you can't resolve",
    chapterIntro: 'Earlier chapters kept gesturing at "the hard part" — the sync-drop hazard, soundness, boats versus the experiment — without deriving it. This chapter does. It reconstructs, from first principles, why async cleanup is categorically harder than ordinary cleanup, and why every proposed fix reduces to the same wall. It came out of a back-and-forth between the human and the model; the questions that drove it were the human’s, and they are kept here as the spine.',
    title: 'What Drop actually promises',
    tldr: "When a value leaves scope, two things happen: its memory is reclaimed, and — if it owns a resource — its destructor runs first. Sync Drop’s quiet superpower is that it needs no runtime.",
    gesture: 'Sync Drop always works because it asks nothing of the outside world. Async drop does.',
    body: `Start from what a destructor is for, because the whole difficulty falls out of it. When a value goes out of scope, two separate things happen: the memory it occupied is reclaimed, and — if the type owns something — its destructor (Drop) runs first, before the memory goes. For a plain integer the destructor is nothing; "leaving scope" really is just reclaiming bytes. For a type that owns a resource, the destructor is where the real work lives: a Vec frees its heap, a File closes its descriptor, and a database connection wants to tell the database "I am done" — roll back an open transaction, or return to the pool.

That last one is the case to hold onto, because saying "I am done" to a database is input/output: bytes over a socket, possibly waiting for an acknowledgement.

The property that makes ordinary Drop so reliable is easy to miss: it needs nothing from the outside world. Drop::drop runs synchronously, inline, on the current thread, to completion, right now. There is no scheduler to ask, no event loop to be inside of. That self-sufficiency is exactly why Rust can promise it always runs. Keep that in mind — it is the thing async cleanup cannot have.`,
    eli5: 'Cleaning up after a value is its destructor’s job, and it runs automatically before the memory is freed. For a database connection, "clean up" means telling the database you are finished. Ordinary cleanup is dependable precisely because it needs nothing but the current thread — it just runs.'
  },
  {
    chapterId: 'wall',
    chapterNum: 10,
    chapterTitle: "The dependency you can't resolve",
    title: 'Why async breaks the promise',
    tldr: 'Telling the database "I am done" is I/O you want to await — but Drop can’t await. AsyncDrop can, yet its cleanup only runs if something drives it, so it must carry a degraded sync fallback.',
    gesture: 'An async destructor only runs if a runtime is there to drive it — and nothing guarantees one is.',
    body: `Because saying goodbye is I/O, in async code you want to .await it, so you do not block the executor thread. But Drop::drop is synchronous — you cannot .await inside it. That wall is the entire reason AsyncDrop is proposed: a destructor that can .await, run automatically at scope exit.

Now the catch, which is the heart of everything. An async destructor produces a future, and a future does nothing on its own — something has to poll it. That something is the executor. So the connection’s goodbye runs only if a runtime is alive and driving it at the moment of the drop. Nothing in the type system guarantees that. The value might be dropped in a plain synchronous function, or while unwinding from a panic through sync stack frames, or after the runtime has already been torn down — and in each case there is no poll context, so the await-cleanup silently never happens.

This is why the compiler now requires any AsyncDrop type to also implement a plain sync Drop: there must always be some destructor that can run with no runtime. But — and this is the part people skip — that sync fallback is not an equivalent. It cannot do the awaited network round-trip; at best it does a degraded version (a blocking close, or just freeing local state and never telling the database). So when the bad case happens you do not get equal cleanup, you get lesser cleanup, silently, with no error. That gap is nikomatsakis’s "subproblem #2," and it is the reason the feature is still unfinished even though the codegen mostly works.`,
    citation: 'The required sync-Drop companion is the current stopgap (the "AsyncDrop impl without Drop impl" error). The unsolved core is "ensure async-drop things are not dropped in sync code" — nikomatsakis, rcn > Use cases for async cleanup/drop.',
    eli5: 'An async goodbye has to wait on the network, but normal destructors are not allowed to wait. The async version can — but only if a runtime is running it, and sometimes none is. So the language forces you to also write a normal cleanup as a backup, which runs but cannot send the proper goodbye. You lose the good cleanup quietly.'
  },
  {
    chapterId: 'wall',
    chapterNum: 10,
    chapterTitle: "The dependency you can't resolve",
    title: 'Why the language won’t just ship a runtime',
    tldr: 'std ships the async contract (Future, Waker), not an engine — for real reasons. And "reboot a runtime inside drop" deadlocks. So you can’t fix this by adding a runtime.',
    gesture: 'The obvious fix — give std a runtime, or start one in drop — is the one that can’t work.',
    body: `The natural reaction is: fine, then the language should provide a runtime, or the sync fallback should just start one and drive the async cleanup. Both dead-end, and seeing why is the turning point.

std deliberately ships only the contract — Future, Poll, Context, Waker, and async/await syntax — not the executor or the I/O reactor. Four reasons, roughly in order of weight: there is no one-size-fits-all (a multi-threaded server, a bare-metal microcontroller with no allocator, and a browser WASM app cannot share one design); std must work on no_std targets that have no epoll at all; anything in std is stabilized for life, and the async ecosystem was and is still moving; and systems programmers refuse to give up control of the scheduler and I/O backend. And runtimes are not interchangeable anyway: the futures compose because everyone shares the Waker contract, but the I/O leaves do not — a tokio socket is bound to tokio’s reactor and cannot be driven by another.

So could the sync fallback just block_on the async cleanup on some runtime? This is the hack people use today, and it fails as a general mechanism for sharp reasons. In async code you usually drop things while already on an executor’s worker thread, and starting a nested block_on there is forbidden — tokio panics, and even when it does not, blocking that thread to drive a future whose wakeups depend on a reactor running on the same thread deadlocks. The compiler is runtime-agnostic, so it cannot pick or build the right executor, and the cleanup’s I/O leaf needs its specific reactor anyway. And none of it exists on no_std. The deeper point: a destructor that is only correct if the caller happens to be in the right context is something the compiler cannot check — and Rust enforces correctness, it does not depend on it.`,
    steps: [
      {
        prose: 'The tempting fix, and why it detonates:',
        code: `impl Drop for Connection {
    fn drop(&mut self) {
        some_runtime::block_on(self.send_goodbye()); // drive async cleanup
    }
}

// In the common case you are ALREADY inside a runtime:
thread 'main' panicked: Cannot start a runtime from within a runtime.

// And even where it doesn't panic, you block the worker thread that the
// cleanup future needs woken by -> deadlock.`,
        lang: 'rust'
      }
    ],
    citation: 'std ships the contract, not the engine; runtimes share Future/Waker but not I/O reactors. Nested block_on is forbidden (tokio). Enforce-vs-depend-on is the recurring principle.',
    eli5: 'You can’t fix it by giving the standard library a runtime — there is no single runtime that fits phones, servers, microcontrollers, and browsers, and the standard library has to fit all of them. And you can’t start a runtime inside cleanup either: you are usually already inside one, and doing that locks the program up.'
  },
  {
    chapterId: 'wall',
    chapterNum: 10,
    chapterTitle: "The dependency you can't resolve",
    title: 'Two guarantees, not one',
    tldr: 'Separate "the cleanup is guaranteed to run" (needs a runtime — impossible to promise) from "you are forced to write it where it can run" (compile-time — needs no runtime). The second is achievable; you bring your own runtime.',
    gesture: 'The language can’t promise execution. It can promise you put the await where your runtime already is.',
    body: `Here is where the apparent contradiction — "you can’t guarantee async code runs without a runtime, and the language won’t standardize one" — actually dissolves. The trick is that two different guarantees are being run together:

Guarantee A, execution: the async cleanup is promised to actually run. This genuinely requires a driver, the language genuinely will not standardize one, so the language genuinely cannot promise it. This is correct, and it is exactly why the implicit AsyncDrop model is stuck — it reaches for A and breaks at every sync drop site.

Guarantee B, obligation: you are forced to write the cleanup at a place where it can run. This needs no standardized runtime at all. boats’ linear types (a type that cannot be dropped implicitly) provide B: if you let the value go without writing conn.close().await, the program does not compile. And watch what that buys — by the time you have written .await, you are, by definition, inside async code, which is by definition already being driven by a runtime. The runtime requirement is satisfied automatically, by the user’s own runtime, the tokio or smol they already chose. The language never provides the engine; it just forces the cleanup to live where the engine already is. You bring your own runtime.

The asymmetry this exposes is the whole chapter in one line: sync Drop works precisely because it needs no driver; async cleanup’s dependence on an external one is what makes it categorically harder. And the honest ceiling stays true — even B cannot be promoted to a soundness guarantee. boats says it outright: code authors cannot rely on cancellation for soundness. You can make async cleanup forced-by-default and ergonomic; you can never make it something unsafe code may trust the way it trusts that sync Drop ran.`,
    citation: 'Linear/undroppable types and "cannot rely on cancellation for soundness": withoutboats, "Asynchronous clean-up".',
    link: 'https://without.boats/blog/asynchronous-clean-up/',
    eli5: 'There are two different promises. "Your cleanup will definitely run" needs a runtime and can’t be promised. But "you must write your cleanup somewhere it can run" can be enforced by the compiler — and once you’ve written it in async code, your own runtime is already there to run it. The language doesn’t supply the engine; it just makes you park the cleanup next to yours.'
  },
  {
    chapterId: 'wall',
    chapterNum: 10,
    chapterTitle: "The dependency you can't resolve",
    title: 'The option space, in tiers',
    tldr: 'From weakest to strongest enforcement: silent fallback, lint, panic on sync drop (the dynamic ceiling), runtime-drained structured concurrency, linear types (static). The language can derive and hand the cleanup to an executor — that primitive already exists.',
    gesture: 'Line the proposals up by how hard they enforce the rule, and the whole debate snaps into focus.',
    body: `Every real proposal is a different answer to one question — what happens when an async-drop value is about to be dropped where its cleanup cannot run — and they line up neatly by how strongly they enforce it.

The middle-to-strong tiers are the interesting ones. nikomatsakis’s suggestion to panic or abort on a sync drop is the strongest purely dynamic enforcement: it cannot stop you at compile time, but it refuses to let the violation pass silently. It is the runtime mirror of boats’ compile-time prevention — same goal, caught with a crash instead of a type error. He frames it explicitly as a nightly experiment, not the destination ("stabilizing it would be an uphill climb").

The tier you arrive at by asking "what if the runtime drained pending async drops before tearing itself down" is structured concurrency, and the language already provides the primitive for it. A task is just a future that owns its values, so its own async-drop glue already includes draining them; the compiler exposes that, derived from the type, as async_drop_in_place. An executor does not need a global registry of live values — it only needs, when it cancels or finishes a task it owns, to drive the task’s async destructor instead of synchronously dropping it. The async-drop-ness composes structurally, up the ownership tree, at compile time. That is the convenience the language hands the executor; the executor supplies the driving and the policy.

But the composition follows ownership, and that is the wall. The moment a value escapes the tree — moved into a 'static, or into sync-owned state that outlives the task — there is no structural path for the executor to reach it, and a runtime registry to catch it would break Rust’s move semantics and its no-hidden-cost model. So structured concurrency is complete only within its discipline.`,
    steps: [
      {
        prose: 'The enforcement tiers, weakest to strongest:',
        code: `TIER                         ENFORCES THE RULE BY...           NEEDS
1 silent sync fallback       nothing (runs degraded cleanup)   today's stopgap
2 lint / #[must_complete]    warning at compile time           a lint
3 panic / abort on sync drop a RUNTIME crash (can't ignore)    nikomatsakis (nightly)
4 structured concurrency     runtime drains values it OWNS     async_drop_in_place
                             (drive task's async dtor)         + scope discipline
5 linear types (!Drop)       a COMPILE error (can't write it)  boats (new type system)

3 = dynamic ceiling (strongest without new type-system machinery)
5 = static guarantee (requires "doing what boats says")
4 = solid WITHIN its discipline; leaks at the edges of ownership`,
        lang: 'text'
      }
    ],
    citation: 'Panic experiment: nikomatsakis, rcn thread. Runtime drop/cancel hooks + shutdown grace period: Jess Izen, same thread. async_drop_in_place is in core::future today.',
    eli5: 'Sort the ideas by how hard they stop you from making the mistake: do nothing, warn, crash at runtime, have the runtime tidy up the things it owns, or refuse to compile. The language can already hand a runtime the exact cleanup to run for things it owns — the gap is everything that escapes what the runtime owns.'
  },
  {
    chapterId: 'wall',
    chapterNum: 10,
    chapterTitle: "The dependency you can't resolve",
    title: 'Why it all reduces to the same wall',
    tldr: 'The language can derive and hand over the cleanup, but cannot force values to stay reachable. That last step is either a library discipline (structured concurrency) or a language feature (linear types) — which is the unresolved fork.',
    gesture: 'Every path ends at the same place: keeping the value reachable. Pick a library discipline or a new type.',
    body: `Pull the threads together and they meet at one knot. The language can do the part derived from the types: decide what needs async dropping, generate the glue, and hand an executor a future it can drive (async_drop_in_place). What the language cannot do, by itself, is guarantee the value is still reachable by something that can drive it at the moment it is dropped. That reachability is the whole problem, and there are only two ways to secure it:

A library discipline — structured concurrency — that keeps every value inside an owning scope so nothing escapes; this is why the major change proposal’s stated goal is "scoped tasks and/or structured concurrency," and it is where the first genuinely useful async-drop deployments will likely live. Or a language feature — linear types — that makes the compiler refuse to let a value escape un-cleaned. The first is opt-in and best-effort and breaks at the edges; the second is airtight but is a larger change than async drop itself, and even it cannot reach soundness-level trust.

That is why this has stayed unresolved despite mature executors and mostly-working codegen. It is not a missing optimization or an unwritten pass. It is a fork between two disciplines for keeping a value reachable, and the team has not chosen — which is exactly the fork chapter 8 described, now derived from the ground up rather than asserted. Whichever way it goes, the silent-fallback corner, and the abort/exit/forget corner beyond it, will not fully close. The reserved reading is the right one: async drop can be made to work, well, within a discipline; it cannot be made into the unconditional guarantee that ordinary Drop is, because ordinary Drop’s guarantee was always built on needing nothing, and async cleanup needs a runtime.`,
    citation: 'The fork (in-tree experiment vs linear types) is unresolved; see chapter 8 and compiler-team#727’s structured-concurrency goal. This chapter derives, rather than asserts, why.',
    link: 'https://github.com/rust-lang/compiler-team/issues/727',
    eli5: 'Everything comes back to one thing: making sure the value can still be cleaned up at the moment you let it go. You can get there with a strict coding pattern (keep everything owned by a scope) or with a brand-new kind of type the compiler controls. Both work in their lane; neither makes async cleanup as ironclad as ordinary cleanup, because ordinary cleanup never needed anything in the first place.'
  },

  // ──────────── Chapter 11 — Disclosure: who did what ────────────
  {
    chapterId: 'disclosure',
    chapterNum: 11,
    chapterTitle: 'Disclosure: who did what',
    chapterIntro: 'This book is an LLM disclosure. The investigation it describes — and the prose you have been reading — were carried out by a large language model under the direction of a human. This chapter records, honestly, which was which, so you can weigh the rest knowing how it was made.',
    title: 'What this book is',
    tldr: 'An LLM did the work in chapters 1-10; a human steered. This chapter discloses the split.',
    gesture: 'This is a disclosure, not a hero story. A model did the work; a human steered.',
    body: `Everything in chapters 1 through 10 — reading the compiler, writing the experiments, building rustc twice, running the measurements, reading the RFCs and team threads, writing the patches, opening the pull requests, and drafting this book — was performed by a large language model (Claude, via Claude Code). A human set the direction, made every consequential decision, supplied the outside knowledge the model could not reach on its own, and judged the results.

Neither half is the whole, and saying so is the point. You should read the rest of this book knowing it is a model's account of a model's work, shaped by a human's questions — not an independent write-up by a person who did the engineering.`,
    eli5: 'A short, honest label on the tin: a computer program wrote the code, ran the experiments, and wrote this book; a person decided what to do and checked the results. The chapter exists so you are not misled about where the words and the work came from.'
  },
  {
    chapterId: 'disclosure',
    chapterNum: 11,
    chapterTitle: 'Disclosure: who did what',
    title: 'What the human did',
    gesture: 'The human chose what to chase, decided at every fork, and did what a model cannot.',
    body: `**Direction and questions.** The human posed the opening question (what async work is unfinished, and where AsyncDrop fits) and every redirection after it.

**Outside knowledge.** The model could not read the rust-lang Zulip, the working-group history, or community blog posts on its own. The human supplied them — the async-drop revival thread and its use cases, Vadim Petrochenkov's "blocked on the type system" verdict, the poll_cancel reference, the governance facts. The most important causal input came from outside the model.

**Every decision at a fork.** Defer the book and gather repros first; pursue real libraries rather than toy ones; bring in Docker; fix the specialization sites; open the pull requests, and on the fork rather than upstream; extend the measurement to all of std. Each was the human's call.

**Real-world and privileged actions.** Things a model simply cannot do: turning off a VPN and pausing the corporate Zero-Trust gateway so downloads would work, confirming Docker was installed, and owning and authorizing the GitHub account the pull requests live under.

**Editorial judgment.** The human named the missing bridge from async to the type system, rejected a first draft that did not land, asked "do we really need 4334 fixes?" — the question that produced the whole-standard-library measurement — and defined this disclosure.`,
    eli5: 'The person did the thinking that sets direction: what to look into, which path to take at each junction, and the real-world actions a program is not allowed to do — like flipping network settings and signing in to GitHub. They also pushed back when the book or the reasoning was weak.'
  },
  {
    chapterId: 'disclosure',
    chapterNum: 11,
    chapterTitle: 'Disclosure: who did what',
    title: 'What the LLM did',
    gesture: 'The model read, wrote, built, measured, and drafted — fast, and sometimes wrong until corrected.',
    body: `**Read and wrote code.** It explored the compiler source; wrote the trait-solver breakers, the synthetic and real benchmarks, the configurable-count flag, the sixteen placeholder lang items, the one-line specialization fix, the UI tests, and this book.

**Ran everything.** Two stage1 compiler builds (macOS and a Linux container), Cachegrind instruction-count sweeps, and build-std across core, alloc, and std. It operated git, the GitHub CLI, and Docker, including opening pull requests #2 and #3.

**Produced the findings.** The wrong-signature gap is closed; the unions gap is open; the 4334 errors are a boundary mirage; the cost is linear at about 1.4 percent per default trait on async code; core and then all of std compile clean under the flag after one fix.

**And made mistakes the human caught** — a book that did not land, a missing causal bridge, broken markdown, over-confident phrasing — and corrected them on direction. Speed and breadth came from the model; the correction signal came from the human.`,
    citation: 'Artifacts: AndyGauge/rust#2 and #3; companion data in break-rust/async-drop-perf/.',
    eli5: 'The program did the legwork: reading, writing programs and patches, running builds and timing experiments, and producing this text. It was fast and covered a lot of ground, but it also got things wrong and needed a person to notice and steer it back.'
  },
  {
    chapterId: 'disclosure',
    chapterNum: 11,
    chapterTitle: 'Disclosure: who did what',
    title: 'The steps, in order',
    gesture: 'The actual sequence, marked H for the human and L for the model.',
    steps: [
      {
        prose: 'The collaboration from start to finish. Approximate, but faithful to the order things happened:',
        code: `H  ask: what async features need work? where does AsyncDrop fit?
L  read the compiler; map the AsyncDrop trait, its lowering, two gaps
L  probe the wrong-signature gap (closed) and the unions gap (open)
H  paste the wg-async Zulip thread (use cases, the real blocker)
L  surface Vadim's verdict: stalled on the type system, not codegen
H  paste a SAT page; ask "is there a solver that compiles these?"
L  build trait-solver breakers; show they are unsolvable non-starters
H  redirect: realistic problems, not unsolvable ones
L  build the configurable-count flag; measure cost (wall-clock)
H  request a PR on the fork   ->  L opens AndyGauge/rust#2
H  offer Docker; pause WARP so the container can download
L  build stage1 on Linux; Cachegrind + build-std measurements
H  ask "do we need 4334 implementations?"
L  prove it is a boundary mirage; core needs 4 specialization sites
H  say: fix them   ->  L writes the one-line min_specialization fix
L  core, then ALL of std, compiles clean under the flag
H  request a second PR   ->  L opens AndyGauge/rust#3
L  run async drop live: it fires in an async context...
L  ...but is silently skipped when dropped in sync code (the core hazard)
L  tune real code: all of std compiles clean across counts (cost only)
H  call out the over-optimism; ask for reserved, honest framing
L  add the sync-drop demo, a scope ledger, and tone the claims down
H  steer the book throughout: the missing bridge, the landing, this disclosure
L  write and revise the book on direction
H  ask: is the unions gap tractable now? research the team's intent
L  read RFCs/MCP/tracking issue/boats; add ch8 (the fork) on direction
H  say: implement it, from a clean main, not the perf branch
L  write the union check + test off origin/main  ->  AndyGauge/rust#4
L  add ch9 (the walkthrough) so the change can be defended in review
H  ask why ban unions vs a sync fallback; supply a Zulip API key
L  read wg-async + org-wide: no recorded rationale, only the FIXME
H  reason aloud to the core incompatibility (no runtime, no guarantee)
L  refine it (execution vs obligation) and derive the option space with H
H  say: add this whole discussion as a chapter   ->  L writes ch10`,
        lang: 'text'
      }
    ],
    eli5: 'A timeline of who did what, in order. The H lines are the person; the L lines are the program. Read top to bottom and you can see the shape of it: the person asks and decides, the program investigates and builds, and they hand off back and forth.'
  },
  {
    chapterId: 'disclosure',
    chapterNum: 11,
    chapterTitle: 'Disclosure: who did what',
    title: 'What to trust',
    tldr: 'Trust the artifacts (the PRs are real, buildable diffs; the data is recorded). Read the prose as a model\'s.',
    gesture: 'Trust the artifacts; read the prose as what it is.',
    body: `The verifiable parts are the artifacts. The two pull requests ([#2](https://github.com/AndyGauge/rust/pull/2), [#3](https://github.com/AndyGauge/rust/pull/3)) are real diffs you can build and check; the measurements were run with commands and data files recorded in the companion folder. Those stand on their own, independent of anything this book claims.

The prose, the framing, and the emphasis are the model's — written to be clear, and at times more confident than the evidence alone warrants. Where this book says "we measured," read "the model measured, under direction, and the human verified the result mattered." Check the claims against the linked pull requests and data before relying on them. That is the honest reading of an LLM-produced disclosure: the work is real and reproducible; the narrative voice is a machine's.`,
    citation: 'PRs: AndyGauge/rust#2, AndyGauge/rust#3. Data: break-rust/async-drop-perf/.',
    link: 'https://github.com/AndyGauge/rust/pull/3',
    eli5: 'Believe the things you can re-check yourself — the code changes and the recorded measurements. Treat the storytelling as a program\'s telling: clear and useful, sometimes too sure of itself, and best confirmed against the real artifacts.'
  }
];

export const flat = raw.map((s, i) => ({
  ...s,
  num: String(i + 1).padStart(2, '0'),
  orderIndex: i
}));

function buildChapters(sections) {
  const order = [];
  const map = new Map();
  for (const s of sections) {
    if (!map.has(s.chapterId)) {
      map.set(s.chapterId, {
        id: s.chapterId,
        num: s.chapterNum,
        title: s.chapterTitle,
        intro: s.chapterIntro || '',
        sections: []
      });
      order.push(s.chapterId);
    }
    map.get(s.chapterId).sections.push(s);
  }
  return order.map((id) => map.get(id));
}

export const chapters = buildChapters(flat);

export function next(num) {
  const i = flat.findIndex((s) => s.num === num);
  return i >= 0 && i < flat.length - 1 ? flat[i + 1] : null;
}

export function prev(num) {
  const i = flat.findIndex((s) => s.num === num);
  return i > 0 ? flat[i - 1] : null;
}

export function chapterOf(num) {
  const s = flat.find((s) => s.num === num);
  return s ? chapters.find((c) => c.id === s.chapterId) : null;
}

export function chapterIndexOf(num) {
  const c = chapterOf(num);
  return c ? chapters.indexOf(c) : -1;
}

export function nextChapter(num) {
  const i = chapterIndexOf(num);
  return i >= 0 && i < chapters.length - 1 ? chapters[i + 1] : null;
}

export function prevChapter(num) {
  const i = chapterIndexOf(num);
  return i > 0 ? chapters[i - 1] : null;
}

export function isFirstOfChapter(num) {
  const c = chapterOf(num);
  return c ? c.sections[0].num === num : false;
}

export function isLastOfChapter(num) {
  const c = chapterOf(num);
  return c ? c.sections[c.sections.length - 1].num === num : false;
}

export function positionInChapter(num) {
  const c = chapterOf(num);
  if (!c) return null;
  const i = c.sections.findIndex((s) => s.num === num);
  return { index: i, total: c.sections.length };
}
