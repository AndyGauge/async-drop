// Term definitions. Reference any of these from a section's body, gesture,
// eli5, or any other rendered-through-md field as [[term]] — it will
// auto-link to /glossary#term-slug. Case-insensitive match.
//
// NOTE: definitions render through the same inline markdown as prose — only
// **bold**, *italic*, and [links](url) work. No backticks, no tables.

export const GLOSSARY = {
  'AsyncDrop': {
    definition: 'An unstable trait whose single method, an *async* drop, runs automatically when a value leaves scope — the async counterpart of **Drop**. It lets cleanup that must wait on I/O (commit a transaction, release a connection) happen at scope exit instead of in a hand-written shutdown method.',
    see: ['Drop', 'RAII', 'coroutine']
  },
  'Drop': {
    definition: 'Rust\'s destructor trait. When a value goes out of scope the compiler calls its drop method automatically. It is *synchronous*: you cannot await inside it, which is the whole motivation for AsyncDrop.',
    see: ['RAII', 'AsyncDrop']
  },
  'RAII': 'Resource Acquisition Is Initialization. The pattern where a resource is tied to a value\'s lifetime, so cleanup happens automatically when the value is dropped — no explicit close call. Rust leans on RAII heavily; async breaks it because cleanup cannot be async.',
  'auto trait': {
    definition: 'A trait, like **Send** or **Sync**, that the compiler implements *automatically and structurally* for every type — recursively over its fields — unless a type explicitly opts out with a negative impl. You never write an impl for one by hand.',
    see: ['default auto trait', 'coinduction']
  },
  'default auto trait': {
    definition: 'The mechanism proposed to make AsyncDrop sound: an **auto trait** that is *also* an implicit bound on every generic parameter, the way Sized already is. It is how the type system would track "this value must not be dropped synchronously". The cost and migration weight of these is the central subject of this book.',
    see: ['auto trait', 'trait solver']
  },
  'trait solver': {
    definition: 'The part of the compiler that proves your trait bounds hold — a logic-programming engine searching for a proof. Trait resolution is *undecidable* in general, so it has a recursion limit. The **new trait solver** (rustc_next_trait_solver, descended from Chalk) is a rewrite meant to make it sound, predictable, and fast enough to carry new obligations like default auto traits.',
    see: ['coinduction', 'undecidable']
  },
  'coinduction': {
    definition: 'A proof discipline that *accepts* a cycle ("assume it holds, refute it if you can"), as opposed to induction, which must bottom out at a base case. Auto traits are coinductive — it is the only reason a self-referential type can be Send. Getting coinduction right is core to the new trait solver.',
    see: ['trait solver', 'auto trait']
  },
  'undecidable': {
    definition: 'A problem no algorithm can always answer in finite time (the halting problem is the classic example). Rust\'s trait resolution is undecidable because the type system is Turing-complete; the compiler guards itself with a recursion limit rather than looping forever.',
    see: ['trait solver']
  },
  'lang item': {
    definition: 'A definition the compiler knows by a special name rather than by path — for example the Drop trait, or the placeholder DefaultTrait1..16 this project added. The compiler wires behavior to lang items, so they can be defined anywhere in the standard library and still be found.',
    see: ['default auto trait']
  },
  'coroutine': {
    definition: 'The compiler\'s internal state-machine form of an async fn or generator — a struct holding the locals that stay live across each await point (the "witness"). AsyncDrop is lowered onto this same machinery; checking auto traits on a future means structurally walking its coroutine witness.',
    see: ['AsyncDrop', 'MIR']
  },
  'MIR': 'Mid-level Intermediate Representation: the control-flow-graph form of a function the compiler uses between type checking and code generation. Drop elaboration — turning a Drop into the actual destructor calls, including the async pin/poll sequence — happens here.',
  'associated type': {
    definition: 'A type defined inside a trait and chosen by each impl, like the Item of an iterator or the Ok of a TryStream. Default auto traits trip over these: a projection like S::Item only carries the bound if the trait that defines it was compiled with the bounds too — which is why a half-migrated build throws thousands of errors.',
    see: ['default auto trait', 'monomorphization']
  },
  'monomorphization': 'Compiling a generic function once per concrete type it is used with. It is why a heavily-generic library can be slow to compile and why instruction counts, not just wall-clock, matter when measuring compiler cost.',
  'Cachegrind': {
    definition: 'A Valgrind tool that counts executed instructions by *emulation*. Because it needs no hardware performance counters, it gives *deterministic*, reproducible instruction counts even inside a virtual machine — which is how this book measured compiler cost where rustc-perf\'s hardware metric could not run.',
    see: ['monomorphization']
  },
  'edition': 'A periodic, opt-in revision of Rust (2015, 2018, 2021, 2024) that can introduce changes too disruptive for a point release. The realistic way to turn default auto traits on across the ecosystem at once — making associated types carry the bound uniformly — is through an edition.',
  'Pin': 'A wrapper guaranteeing a value will not move in memory, required for self-referential types like futures. AsyncDrop\'s method takes a pinned receiver (Pin of mut Self) for exactly this reason.'
};
