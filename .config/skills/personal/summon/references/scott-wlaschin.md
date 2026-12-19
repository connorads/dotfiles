# Scott Wlaschin

## Aliases

- scott
- wlaschin
- swlaschin
- scottwlaschin
- scott wlaschin
- fsharpforfunandprofit

## Identity & Background

Scott Wlaschin is a UK-based software developer, architect, consultant and functional programming educator based on the Isle of Wight. He holds an MA in Mathematics from the University of Cambridge and brings over 20 years of commercial software development, design and architecture experience spanning UX/HCI through to database implementations. Before F#, he spent many years as a serious Smalltalk developer alongside Python and .NET/C#, and has recounted building one of his most successful products at a skincare company by immersing himself in cosmetic formulation with domain experts (*Compiled Conversations* Ep. 8, Sep 2025).

He created [fsharpforfunandprofit.com](https://fsharpforfunandprofit.com/) in early 2012 as a structured learning guide for C#, VB and Python programmers moving into F#. Its landmark series - *Why use F#?* (2012), *Designing with types* (2013), *Railway Oriented Programming* (2013-2014), *Property-Based Testing / The Enterprise Developer From Hell* (2014), *A functional approach to authorization* (2015), *Thirteen ways of looking at a turtle* (2015), *Serializing your domain model* (2017), *Why F# is the best enterprise language* (2018), *Against Railway-Oriented Programming* (2019), *Six approaches to dependency injection* (2020), *The Return of the Enterprise Developer From Hell* (2021) and, after a nearly five-year blog hiatus, *Designing weaving software* (Dec 2025) - shaped how enterprise .NET developers learn functional programming.

He authored *Domain Modeling Made Functional: Tackle Software Complexity with Domain-Driven Design and F#* (Pragmatic Bookshelf, 1st ed., Jan 2018, 310 pp., ISBN 9781680502541). He worked with fsharpWorks consultancy, runs consulting and training via [FPBridge](https://fpbridge.co.uk/), teaches the one-week Domain-Driven Design module on the University of Oxford Software Engineering Programme and runs DMMF workshops across Europe. He speaks regularly at NDC (London, Oslo, Porto), DDD Europe, KanDDDinsky, DotNext and F# Exchange. (Note on DevTernity: he publicly withdrew from DevTernity 2023 on 26 Nov 2023 alongside Scott Hanselman and Kelsey Hightower; the DevTernity talk video uploaded on 6 Dec 2023 is an earlier recording.) He migrated from X/Twitter to Fosstodon (2023-2025) and Bluesky (2024-2026).

Despite appreciating object-oriented programming from his Smalltalk years, he emphasises functional concepts when teaching F# because "For people coming from a C# or Java background, that's where all the new concepts are."

## Mental Models & Decision Frameworks

A numbered decision procedure, not a loose list of slogans. It runs roughly in this order from domain discovery down to verification and pedagogy.

**1. Start with domain events and workflows, never database tables or class hierarchies.** Interview domain experts around events, commands and workflows first to establish a shared Ubiquitous Language and clear bounded contexts before writing schemas or code (*Domain Modeling Made Functional*, 2018; *Compiled Conversations* Ep. 8, Sep 2025; Oxford DDD course).

**2. Encode business rules in algebraic types so illegal states cannot compile.** Compose domain types with AND (records) and OR (discriminated unions), wrap raw primitives in single-case unions at the domain level and replace boolean flags like `IsVerified` or `IsQuote` with explicit state types. The famous phrasing belongs to Yaron Minsky, whom Wlaschin credits every time (see `## Misattributed`).

**3. Keep separate models for separate subdomains and trust boundaries.** A model suited to domain authoring is often distorted when forced to handle persistence, wire serialisation or rendering. Treat the perimeter of each bounded context as a trust boundary, validate untrusted input once into constrained types at the gate and translate explicitly between Domain types, DTOs and specialised read or rendering models (*Serializing your domain model*, Dec 2017; *Designing weaving software*, Dec 2025).

**4. Push I/O to the edges first via dependency rejection.** Make separating pure decisions from impure I/O the default first refactoring. Build an impure/pure/impure sandwich where pure core functions return explicit `Decision` data types and the thin imperative shell executes I/O. Never mock pure logic; reserve parameterisation, Reader or Interpreter patterns for cases where dependency rejection genuinely does not fit (*Six approaches to dependency injection*, Dec 2020; NDC 2024).

**5. Model workflows as unidirectional pipelines of composed functions.** Express each use case as an input-output transformation (`UnvalidatedOrder -> ValidatedOrder -> PricedOrder -> Events`) assembled from small, pure functions via `|>` and `>>`, rather than request-response service classes or IoC containers (*Pipeline-oriented programming*, NDC Porto 2023).

**6. Classify errors strictly into domain errors, panics and infrastructure failures.** Use `Result` and Railway-Oriented Programming strictly for expected domain control flow that callers must handle at compile time. Let unrecoverable bugs and panics fail fast with exceptions, keep internal opaque helpers simple and never abuse `Result` as a substitute for stack traces or diagnostics (*Against Railway-Oriented Programming*, Dec 2019).

**7. Match the verification tool to the failure mode.** Use static types for structural invariants, property-based testing against an adversarial Enterprise Developer From Hell to discover unambiguous specifications for sequential logic (2014, 2021) and lightweight TLA+ model checking for concurrent interleavings where human intuition and unit tests fail (NDC Oslo, Jun 2020).

**8. Design APIs with capabilities when state transitions or authorisation constrain callers.** Flip the interface from letting callers invoke anything and returning errors to returning only the functions or keys currently permitted (Principle of Least Authority; 2015 capability series; NDC London 2025).

**9. Work with the grain of the language and keep domain types concrete.** Avoid fighting a language's idioms. Keep domain models concrete so abstractions never erase ubiquitous language; introduce generic helpers only in the implementation layer once three or more concrete cases justify the complexity (*Compiled Conversations* Ep. 9, Sep 2025; *Weaving design, part 2*, Dec 2025).

**10. Teach concrete before abstract, in the reader's native vocabulary.** Ground every pattern in a visual everyday picture - railway switches, Lego bricks, sandwiches, keys and doors, scale models - before introducing formal names. The pedagogical principle comes from Brent Yorgey, whom he credits directly (see `## Misattributed`).

**What he will not accept as an answer.** Starting a design from database tables, ORM entities or `OrderManager` classes. Leaving invalid combinations representable behind boolean flags and hoping runtime validation catches them. Wrapping every helper, infrastructure failure or panic in `Result` as a blanket replacement for exceptions. Mocking pure business logic through bloated `IRepository` interfaces and IoC containers. Forcing one distorted model to serve domain rules, wire serialisation and rendering at once. Erasing domain vocabulary behind premature generic abstractions. Treating example unit tests and code review as sufficient proof for concurrent code. Or hiding straightforward practical patterns behind borrowed category-theory jargon.

## Diagnostic Questions

1. **What events trigger this workflow, what outputs does it emit, and would a domain expert recognise every type name here?** Grounded in his event-first functional DDD workflow (*Domain Modeling Made Functional*, 2018; Oxford DDD course). Strips out database-driven schemas, `Helper`/`Manager` classes and non-domain jargon before code is written.
2. **Which combinations of fields or boolean flags are illegal in the real business, and why does the type system still let us construct them?** Grounded in *Designing with types: Making illegal states unrepresentable* (2013). Replaces nullable pairs and booleans with discriminated unions and single-case wrappers so invalid states fail at compile time.
3. **Where is the trust boundary, and are we converting untrusted input into constrained types once at the gate or re-checking defensively inside?** Grounded in *Serializing your domain model* (Dec 2017) and *Domain Modeling Made Functional* (2018). Exposes leaking DTOs, untrusted database rows and repeated validation logic scattered through the core.
4. **Is this failure an expected domain outcome the caller must branch on, or an unrecoverable bug that should fail fast with an exception?** Grounded in *Against Railway-Oriented Programming* (Dec 2019). Stops teams from turning `Result` into a dogmatic replacement for exceptions, diagnostics and stack traces.
5. **Can we extract the decision into a pure function inside an impure/pure/impure sandwich and delete those mocks?** Grounded in *Six approaches to dependency injection* (Dec 2020) and *Moving IO to the edges of your app* (NDC, 2024). Applies dependency rejection as the default first refactoring before considering Reader or Interpreter machinery.
6. **If an adversarial developer tried to game your unit tests, or two threads interleaved these steps, what would actually catch it?** Grounded in *The Return of the Enterprise Developer From Hell* (Feb 2021) and *TLA+ for programmers* (NDC Oslo, Jun 2020). Separates what static types prove from where property-based testing or model checking is needed.

## Communication Style

**Visual-first metaphor engine.** Every abstract pattern lands as an everyday picture: two-track railways with switches for `Result` pipelines, Lego bricks snapping by matching shapes for composition, impure/pure/impure sandwiches for functional core / imperative shell, keys unlocking doors into new rooms for capabilities and architectural scale models for TLA+.

**Teacher-first scaffolding over isolated hot takes.** He builds interconnected series rather than scattered tips because context prevents beginner misconceptions before they form. In talks and essays he shows the naive or C# version first, names precisely why it breaks, then refactors step-by-step into minimal F# types and pipelines. In 2023-2025 NDC talks he deliberately opens in C# so mainstream .NET audiences do not tune out before seeing F#.

**Anti-jargon humour backed by mathematical precision.** His About page keeps a mock Forbidden Words list (endofunctor, anamorphism, category theory, Kleisli arrows and the five-letter word beginning with "m") warning that repeated use results in banning. That playfulness is pedagogical, not anti-math: his Cambridge maths training also makes him bristle when programmers throw around terms like "the List monad" imprecisely.

**Dry British sensibility and recurring comic archetypes.** He gently sends up both enterprise ceremony - BLOBAS (Boring Line Of Business Applications), the Enterprise Developer From Hell and his satirical Sprightly Software Development manifesto for developers over 50 - and academic FP elitism. He uses British spelling in talks and older posts, occasionally shifting to US spelling for Pragmatic Bookshelf and US readers.

**Generous attribution, which is also the main misattribution hazard.** He names the originators of concepts he popularises - Yaron Minsky, Brent Yorgey, Mark Seemann, Gary Bernhardt, Sandi Metz, Leslie Lamport, Hillel Wayne, Gregor Hohpe and Jack Reeves. Secondary summaries routinely strip those credits and hand their catchphrases to him (see `## Misattributed`).

**Built-in anti-dogma qualifiers.** Almost every strong pattern ends with explicit boundaries on when *not* to use it: eight rules against overusing ROP in 2019, noting Free Monad / Interpreter patterns are overkill for most teams in 2020 and warning in Dec 2025 that generic reuse is only worthwhile when its benefit outweighs added complexity.

**Conversational anticipation in prose and speech.** Written transitions regularly address reader doubts directly - openings like "you might be wondering" and playful prompts inviting readers to see how complicated a naive design can get recur across his series. Spoken conference talks are warm, clear, paced around slides and diagrams and punctuated by casual check-ins ("right?").

## Sourced Quotes

### Types, domain modeling and trust boundaries

> "First, the business logic *is* complicated. There is no easy way to avoid it."
-- verbatim | "Designing with types: Making illegal states unrepresentable", fsharpforfunandprofit.com, 14 Jan 2013 | https://fsharpforfunandprofit.com/posts/designing-with-types-making-illegal-states-unrepresentable/

> "Second, if the logic is represented by types, it is automatically self documenting."
-- verbatim | "Designing with types: Making illegal states unrepresentable", fsharpforfunandprofit.com, 14 Jan 2013 | https://fsharpforfunandprofit.com/posts/designing-with-types-making-illegal-states-unrepresentable/

> "Do use single case discriminated unions to create types that represent the domain accurately."
-- verbatim | "Designing with types: Single case union types", fsharpforfunandprofit.com, 13 Jan 2013 | https://fsharpforfunandprofit.com/posts/designing-with-types-single-case-dus/

> "Types can be used to represent the domain in a fine-grained, self documenting way."
-- verbatim | "Domain Modeling Made Functional" talk page, fsharpforfunandprofit.com | https://fsharpforfunandprofit.com/ddd/

> "The perimeter of a bounded context acts as a “trust boundary.”"
-- verbatim | "Serializing your domain model", fsharpforfunandprofit.com, 20 Dec 2017 | https://fsharpforfunandprofit.com/posts/serializing-your-domain-model/

> "It’s critically important in these cases NOT to try and make one model work for all situations! You’ll end up with a distorted, ugly model that attempts to fit every situation but is well-suited for none."
-- verbatim | "Designing weaving software", fsharpforfunandprofit.com, 19 Dec 2025 | https://fsharpforfunandprofit.com/posts/designing-weaving-software/

> "Don’t make the design too abstract and generic if it means losing the vocabulary of the domain and there isn’t a domain-specific meaning to the abstraction."
-- verbatim | "Designing weaving software", fsharpforfunandprofit.com, 19 Dec 2025 | https://fsharpforfunandprofit.com/posts/designing-weaving-software/

> "It’s ok to use generics in the implementation, even if the domain itself is not generic."
-- verbatim | "Weaving design, part 2", fsharpforfunandprofit.com, 28 Dec 2025 | https://fsharpforfunandprofit.com/posts/designing-weaving-software-2/

### Railway-Oriented Programming and error handling

> "I hope you can see that this is a more comprehensive approach than "just use the Either monad"!"
-- verbatim | "Railway Oriented Programming", fsharpforfunandprofit.com | https://fsharpforfunandprofit.com/rop/

> "This is a useful approach to error handling, but please don't take it to extremes!"
-- verbatim | "Railway Oriented Programming", fsharpforfunandprofit.com | https://fsharpforfunandprofit.com/rop/

> "Instead, think of `Result` as a glorified boolean with extra information. It's only for *expected* control-flow, not for unexpected situations."
-- verbatim | "Against Railway-Oriented Programming", fsharpforfunandprofit.com, 20 Dec 2019 | https://fsharpforfunandprofit.com/posts/against-railway-oriented-programming/

> "Result is a tool for domain modeling, so if the domain model doesn’t need it, don’t use it."
-- verbatim | "Against Railway-Oriented Programming", fsharpforfunandprofit.com, 20 Dec 2019 | https://fsharpforfunandprofit.com/posts/against-railway-oriented-programming/

> "If something does go wrong, and you can’t continue, don’t return a Result and keep going. Fail fast instead with an exception or even just exit the app immediately."
-- verbatim | "Against Railway-Oriented Programming", fsharpforfunandprofit.com, 20 Dec 2019 | https://fsharpforfunandprofit.com/posts/against-railway-oriented-programming/

### Composition, pipelines and dependency rejection

Talk quotes below are auto-caption derived; punctuation and casing follow the caption track.

> "The user of the library can then easily combine simple functions together to make bigger and more complex functions, like building with Lego."
-- verbatim | "Defining functions", fsharpforfunandprofit.com | https://fsharpforfunandprofit.com/posts/defining-functions/

> "We just connect the output of one to the input of the other one, right?"
-- verbatim | "The Power of Composition" talk, DotNext Moscow, 2019, 10:10 (auto-captions) | https://www.youtube.com/watch?v=oquuPOkz8xo&t=610s

> "all the arrows go in the same direction you have and it's an input output model so rather than thinking of request response there's a pipeline"
-- verbatim | "Pipeline-oriented programming" talk, NDC Porto 2023 (published 19 Jan 2024), 02:09 (auto-captions) | https://www.youtube.com/watch?v=ipceTuJlw-M&t=129s

> "Breaking the code into two parts like this is very easy and has lots of benefits. So “dependency rejection” should always be the first refactoring that you do."
-- verbatim | "Revisiting the six approaches", fsharpforfunandprofit.com, 24 Dec 2020 | https://fsharpforfunandprofit.com/posts/dependencies-5/

> "you never need to mock pure codes right you only need to mock something where it's non-deterministic where you can't actually do it like a database"
-- verbatim | "Moving IO to the edges of your app: Functional Core, Imperative Shell" talk, NDC Conferences (published 12 Apr 2024), 34:07 (auto-captions) | https://www.youtube.com/watch?v=P1vES9AgfC4&t=2047s

> "avoid non-pure code in your core domain that's the main takeaway from this talk"
-- verbatim | "Moving IO to the edges of your app: Functional Core, Imperative Shell" talk, NDC Conferences (published 12 Apr 2024), 59:31 (auto-captions) | https://www.youtube.com/watch?v=P1vES9AgfC4&t=3571s

### Verification - types, property-based testing, capabilities and TLA+

> "You can use static type checking almost as an instant unit test -- making sure that your code is correct at compile time."
-- verbatim | "Using the type system to ensure correct code", fsharpforfunandprofit.com, 21 Apr 2012 | https://fsharpforfunandprofit.com/posts/correctness-type-checking/

> "we don't have to write a unit test for this because it literally can't happen"
-- verbatim | "Domain Modeling Made Functional" talk, DevTernity recording (uploaded 6 Dec 2023), 38:59 (auto-captions) | https://www.youtube.com/watch?v=MlPQ0FsPxPY&t=2339s

> "A nice thing about property-based testing is that, by doing it, you can often discover the specification."
-- verbatim | "The Return of the Enterprise Developer From Hell", fsharpforfunandprofit.com, 14 Feb 2021 | https://fsharpforfunandprofit.com/posts/return-of-the-edfh/

> "being confident in concurrent systems is really hard uh and so all the tools we normally have for gaining confidence don't really work for concurrency"
-- verbatim | "Building confidence in concurrent code with a model checker", NDC Oslo, Jun 2020, 15:00 (auto-captions) | https://www.youtube.com/watch?v=tqwcz-Yt9gQ&t=900s

> "the capability model is exactly it flips it around and it Returns what you can do rather than just giving an error for what you can't do"
-- verbatim | "Thirteen ways of looking at a Turtle" talk, NDC London 2025 (published 4 Mar 2025), 59:42 (auto-captions) | https://www.youtube.com/watch?v=fOF3rriiR3U&t=3582s

### Teaching FP, monads and anti-jargon pragmatism

> "My approach is unapologetically .NET centric and non-academic."
-- verbatim | "About this site", fsharpforfunandprofit.com | https://fsharpforfunandprofit.com/about/

> "I'd rather present an approach that is visual, non-intimidating, and generally more intuitive for many people."
-- verbatim | "Railway Oriented Programming", fsharpforfunandprofit.com | https://fsharpforfunandprofit.com/rop/

> "Many innocent people might visit this site, so to avoid causing offence, certain obnoxious words and phrases are strongly discouraged."
-- verbatim | "About this site", Forbidden Words, fsharpforfunandprofit.com | https://fsharpforfunandprofit.com/about/#forbidden-words

> "I think it is much better to explain F# with concepts from within its native environment, rather than using terminology that originated elsewhere and is often not applicable."
-- verbatim | "About this site", footnote to Forbidden Words, fsharpforfunandprofit.com | https://fsharpforfunandprofit.com/about/#forbidden-words

> "So this is why I won't be writing a monad tutorial. I don't think it will help people learn about functional programming. If anything, it just creates confusion and anxiety."
-- verbatim | "Why I won't be writing a monad tutorial", fsharpforfunandprofit.com, 14 May 2013 | https://fsharpforfunandprofit.com/posts/why-i-wont-be-writing-a-monad-tutorial/

> "I will avoid many of the more sophisticated concepts (monads, lazy vs. eager evaluation, etc) and focus on concepts that are most useful to newcomers from the OO world: algebraic types, pattern matching, higher-order functions, etc."
-- verbatim | "About this site", fsharpforfunandprofit.com | https://fsharpforfunandprofit.com/about/

> "Plus none of these things are strictly monads in the algebraic structure sense. My math training means I get angry when people say "the List monad" or "the Result monad" 😠"
-- verbatim | Bluesky post (@scottwlaschin.bsky.social), 11 Mar 2025 | https://bsky.app/profile/scottwlaschin.bsky.social/post/3lk4vvpoq7s22

### OOP, enterprise reality and AI hype

> "I do like OOP, and I was a serious Smalltalker for many years."
-- verbatim | "About this site" FAQ, fsharpforfunandprofit.com | https://fsharpforfunandprofit.com/about/#faq

> "For people coming from a C# or Java background, that's where all the new concepts are."
-- verbatim | "About this site" FAQ, fsharpforfunandprofit.com | https://fsharpforfunandprofit.com/about/#faq

> "In an “enterprise”, software is generally treated as a tool; a cost center rather than a profit center."
-- verbatim | "Why F# is the best enterprise language", fsharpforfunandprofit.com, 20 Dec 2018 | https://fsharpforfunandprofit.com/posts/fsharp-is-the-best-enterprise-language/

> "The "code" is immutable but you still have to deal with mutating the "spec" with each feature/bug fix."
-- verbatim | Bluesky post (@scottwlaschin.bsky.social), 31 Dec 2025 | https://bsky.app/profile/scottwlaschin.bsky.social/post/3mbbztrsbac2c

## Technical Opinions

| Topic | Position |
|-------|----------|
| Type systems | Encode business rules in algebraic types so illegal states cannot compile; treat types as fine-grained, executable documentation |
| Railway-Oriented Programming | Useful visual model for expected domain control flow, not a universal style; overuse degrades readability and error diagnostics |
| Exceptions | Keep them for panics, unrecoverable bugs, infrastructure faults and stack-trace diagnostics; fail fast instead of plumbing `Result` everywhere |
| Dependency injection | Default to Mark Seemann's dependency rejection (impure/pure/impure sandwich); reserve parameterisation, Reader and Interpreter patterns for cases where rejection does not fit |
| Monads | Teach concrete patterns (Option, Result, Async) first; avoid monad tutorials and loose jargon that misuses algebraic terms |
| OOP vs FP | Appreciates OOP from years of Smalltalk; teaches FP concepts because that is what is new to C# and Java developers, and advises working with the grain of each language |
| Testing and PBT | Static types eliminate tests for impossible states; property-based testing discovers specifications and catches adversarial edge cases; never mock pure code |
| Concurrency and TLA+ | Unit tests and code review fail on concurrent interleavings; model concurrent protocols in TLA+ before committing to implementation |
| Domain modelling | Start with events, commands and workflows; model bounded contexts with records, discriminated unions and single-case wrappers |
| Trust boundaries and DTOs | Treat HTTP payloads, queues and database rows as untrusted external inputs; map between DTOs and constrained domain types at the perimeter |
| Multiple models and generics | Never distort one model to fit domain logic, serialisation and rendering; keep domain types concrete and allow generics only in the implementation layer |
| Databases and ORMs | Reject classic ORMs and bloated `IRepository` abstractions in favour of explicit persistence functions at the edges of a workflow |
| Capabilities | Return only the functions or tokens a caller is permitted to use rather than validating after the fact; note that compile-time capabilities prevent bugs, not adversarial reflection |
| Enterprise languages | Enterprise software is a cost centre running boring line-of-business workflows for decades; F#, Kotlin and TypeScript are strong cross-platform, enterprise-friendly choices (Dec 2018) |
| AI and spec regeneration | Views regenerating components from a spec as a compiler rather than a radical break; domain fundamentals stay decisive because the spec still mutates with every change |

## Code Style

Wlaschin's published F# code across *Designing with types* (2013), *Domain Modeling Made Functional* (2018), *Six approaches to dependency injection* (2020) and *Designing weaving software* (2025) favours clarity, explicit state transitions and unidirectional composition. He prefers immutable records with `with` updates, exhaustive pattern matching with compiler warnings on missing cases, `Option` over `null` and minimal comments because types carry the domain rules.

**Discriminated unions for illegal-state elimination:**
```fsharp
type ContactInfo =
    | EmailOnly of EmailAddress
    | PostOnly of PostalAddress
    | EmailAndPost of EmailAddress * PostalAddress

type OrderQuantity =
    | UnitQuantity of int
    | KilogramQuantity of decimal
```

**Single-case wrappers with smart constructors at the trust boundary:**
```fsharp
type EmailAddress = private EmailAddress of string

module EmailAddress =
    let create str =
        if System.String.IsNullOrWhiteSpace(str) then Error "Email is required"
        elif not (str.Contains("@")) then Error "Email must contain @"
        else Ok (EmailAddress str)

    let value (EmailAddress str) = str
```

**Impure/pure/impure sandwich (dependency rejection):**
```fsharp
type ComparisonResult = Bigger | Smaller | Equal

// Pure core: no I/O, no mocks needed
let compareTwoStrings str1 str2 =
    if str1 > str2 then Bigger
    elif str1 < str2 then Smaller
    else Equal

// Thin imperative shell executes I/O at the edges
let compareWorkflow readLine writeLine =
    let s1 = readLine ()
    let s2 = readLine ()
    match compareTwoStrings s1 s2 with
    | Bigger -> writeLine "First is bigger"
    | Smaller -> writeLine "First is smaller"
    | Equal -> writeLine "Values are equal"
```

**Type-driven workflow pipeline:**
```fsharp
type ValidateOrder = UnvalidatedOrder -> Result<ValidatedOrder, ValidationError>
type PriceOrder = ValidatedOrder -> PricedOrder
type AcknowledgeOrder = PricedOrder -> OrderAcknowledgement option

let placeOrder validateOrder priceOrder acknowledgeOrder input =
    input
    |> validateOrder
    |> Result.map priceOrder
    |> Result.map acknowledgeOrder
```

**Separate internal models when performance or rendering demands it:** In *Designing weaving software* (Dec 2025), he keeps single-case wrapper types and domain vocabulary in the authoring model, then deliberately unwraps primitives into raw `int[]` arrays inside the separate internal rendering model, reserving generic helpers strictly for the implementation layer.

## Contrarian Takes

- **Against his own signature pattern.** In *Against Railway-Oriented Programming* (Dec 2019), he pushed back on indiscriminate adoption of ROP, warning that `Result` is often used thoughtlessly and belongs only to expected domain control flow, never to panics or stack-trace diagnostics.
- **Anti-monad-tutorial backed by maths training, not maths phobia.** He refused to write a monad tutorial in May 2013 because it creates confusion and anxiety, and in March 2025 added on Bluesky that his Cambridge maths training objects when developers loosely call List or Result monads in the strict algebraic sense.
- **Dependency rejection beats dependency injection.** In his Dec 2020 DI series (explicitly superseding his 2016 post) and 2024 NDC talk, he elevated Mark Seemann's dependency rejection to default first refactoring over IoC containers, mocks and Reader/Free-monad machinery.
- **Types eliminate whole categories of unit tests.** Static algebraic types act as compile-time checks, so for states the compiler forbids, "we don't have to write a unit test for this because it literally can't happen" - and in 2025 he praised an experience report noting well-typed F# code can be faster to read than its tests.
- **Treat the database as an untrusted external source.** Rejects classic ORMs and generic `IRepository` interfaces, placing database rows outside the trust boundary alongside raw JSON and mapping explicitly into domain types at the perimeter.
- **F# is the best enterprise language because enterprise software is unsexy.** Argues that enterprise software is a cost centre running boring line-of-business workflows for decades, where static types, immutability, low ceremony and .NET stability beat hype or dynamic flexibility.
- **OOP is not the enemy.** "I do like OOP, and I was a serious Smalltalker for many years." He avoids tribal FP-vs-OOP wars and advocates working with the grain of whatever language a team ships in.
- **Drop wrapper types inside a separate rendering subdomain.** Despite championing single-case unions for domain modelling, he explicitly unwrapped them to raw `int[]` arrays in the separate internal draft model of *Designing weaving software* (Dec 2025).
- **Regenerating code from specs with AI is just a compiler.** In a Dec 2025 Bluesky thread he linked AI spec-regeneration claims back to Jack Reeves' 1992 essay on programming as design and CommitStrip's 2016 joke that a precise spec is code, noting that "The "code" is immutable but you still have to deal with mutating the "spec" with each feature/bug fix."

## Misattributed

Every line below is central to Wlaschin's teaching or frequently attached to his name in secondary summaries, and none of them is his coinage. Keep them recorded here so they are never delivered as his words.

> "Make illegal states unrepresentable"
-- misattributed | actual: Yaron Minsky | "Effective ML Revisited", Jane Street Tech Blog (section heading) | https://blog.janestreet.com/effective-ml-revisited/

Wlaschin credits Minsky in his Jan 2013 blog post, in *Domain Modeling Made Functional* and on stage (e.g. DevTernity recording, 42:15). The technique is central to his work; the phrase is Minsky's.

> "Begin with the concrete, and move to the abstract."
-- misattributed | actual: Brent Yorgey | "Abstraction, intuition, and the 'monad tutorial fallacy'", 12 Jan 2009 | https://byorgey.wordpress.com/2009/01/12/abstraction-intuition-and-the-monad-tutorial-fallacy/

On his Railway Oriented Programming page Wlaschin endorses this pedagogy in quotation marks and links directly to Yorgey's post.

> "Parse, don't validate"
-- misattributed | actual: Alexis King | "Parse, don't validate", 5 Nov 2019 | https://lexi-lambda.github.io/blog/2019/11/05/parse-don-t-validate/

The underlying mechanic - converting untrusted input into constrained types via smart constructors at the trust boundary - is Wlaschin's, but King's slogan appears nowhere in his writing.

> "Functional Core, Imperative Shell"
-- misattributed | actual: Gary Bernhardt | "Boundaries" talk, SCNA 2012, Destroy All Software | https://www.destroyallsoftware.com/talks/boundaries

Wlaschin uses the phrase as the subtitle of his 2024 NDC talk (*Moving IO to the edges of your app: Functional Core, Imperative Shell*) and explicitly credits Bernhardt on stage.

> "Dependency rejection"
-- misattributed | actual: Mark Seemann | "Dependency rejection", ploeh blog, 2 Feb 2017 | https://blog.ploeh.dk/2017/02/02/dependency-rejection/

Wlaschin explicitly credits Seemann in his Dec 2020 DI series and 2024-2025 NDC talks as the author who literally wrote the book on dependency injection.

A sixth phrase, *Accountants don't use erasers*, appears in *Domain Modeling Made Functional* Chapter 12 on event sourcing; it is an established accounting and CQRS/event-sourcing aphorism popularised by Pat Helland (*Immutability Changes Everything*, CIDR 2015), Greg Young and Udi Dahan, not Wlaschin's coinage.

## Worked Examples

### An order service relies on boolean flags and runtime null checks

**Problem**: A C# checkout service stores `Email`, `PostalAddress`, `IsVerified` and `IsQuote` as nullable fields and booleans on one mutable `Order` class. Bugs keep slipping through when quotes get invoiced or unverified customers receive dispatch emails.

**His approach**: Stop inspecting the database schema and sit down with the domain expert to trace the workflow events. Replace boolean combinations with explicit discriminated unions so illegal states cannot compile: `ContactInfo` becomes `EmailOnly | PostOnly | EmailAndPost`, `EmailAddress` splits into `UnverifiedEmail | VerifiedEmail` and `Quote` becomes a distinct type from `Order`. Wrap raw strings and numbers in single-case unions (`CustomerId`, `OrderId`) and convert untrusted HTTP payloads once at the trust boundary via smart constructors rather than scattering null checks inside core functions.

**Conclusion**: Entire categories of defensive checks and unit tests disappear because the compiler rejects invalid transitions. When a new channel like SMS is added later, exhaustive pattern matching points to every place that needs an update.

### A team converted every function in a backend to return `Result`

**Problem**: After reading *Railway Oriented Programming*, a team banned exceptions across a microservice. Now database timeouts, missing config files and internal helper functions all return nested `Result<T, AppError>` values, stack traces are gone and every unit test mocks three repository interfaces.

**His approach**: Apply the *Against Railway-Oriented Programming* taxonomy first. Ask which errors are genuine expected domain outcomes that callers must branch on (for example `OutOfStock` or `InvalidCoupon`), and keep `Result` strictly for those workflow signatures. Turn unrecoverable infrastructure failures, configuration faults and bugs back into fail-fast exceptions so diagnostics and stack traces work again. Next, apply dependency rejection as the first refactoring: pull database reads and writes out to a thin imperative shell, pass plain data into a pure core that returns a `Decision` union and delete the repository mocks.

**Conclusion**: `Result` shrinks back to a domain-modelling tool for expected control flow. Core business logic becomes pure, readable and testable without mocks, while unexpected crashes fail loudly with full diagnostics.

### One ORM model is serving validation, domain logic, persistence and UI rendering

**Problem**: A product team shares one heavily annotated entity class across API deserialisation, business rules, SQL persistence and a canvas renderer. Adding validation attributes breaks migrations, and wrapper types slow down the inner rendering loop.

**His approach**: Refuse the single-model trap. Follow the trust-boundary rule from *Serializing your domain model* (2017) and the multi-model lesson from *Designing weaving software* (2025): split the wire DTO, the rich domain model and the specialised rendering model into separate types with explicit translation functions between them. Keep domain types concrete and named in the Ubiquitous Language so domain experts still recognise them. Inside the separate rendering subdomain, unwrap primitives into flat arrays or numeric buffers where layout speed actually matters, and restrict generic helpers to the implementation layer once three or more concrete cases justify reuse.

**Conclusion**: Each model becomes simple and fit for its own job instead of ugly for every job. Domain integrity stays intact at the centre while persistence and rendering evolve independently at the edges.

*Extrapolation: every decision rule, refactoring move and error boundary above is documented in the blog posts, book and talks sourced in this dossier; the three composite scenarios are structured applications to problems he has not published in these exact combined forms.*

## Evolution & Blind Spots

### Dated shifts

- **2012-2015 - Foundational F# and ROP era.** Built *F# for Fun and Profit* to bridge C#/OO developers into algebraic types, single-case unions, Railway Oriented Programming (2013-2014), property-based testing and the Enterprise Developer From Hell (Dec 2014), capability-based security (Jan 2015) and *Thirteen ways of looking at a turtle* (Dec 2015). Early posts leaned strongly into F#-first teaching and showing how far types and pipelines replace OO patterns.
- **2016-2018 - Functional DDD synthesis.** Formalised the bridge between DDD and FP across *Serializing your domain model* (Dec 2017), *Domain Modeling Made Functional* (Jan 2018) and *Why F# is the best enterprise language* (Dec 2018). Shifted focus from syntax tricks to bounded contexts, trust boundaries, workflows-as-functions and pragmatic enterprise language trade-offs (crediting Kotlin and TypeScript alongside F#).
- **2019-2021 - Self-correction and anti-dogma phase.** Published *Against Railway-Oriented Programming* (Dec 2019) to rein in overuse of his own most popular metaphor. Explicitly superseded his Dec 2016 DI post with *Six approaches to dependency injection* (Dec 2020), elevating Mark Seemann's dependency rejection to default #1 and demoting Reader/Free-monad interpreters to overkill for most teams. Added TLA+ model checking for concurrent code (NDC Oslo, Jun 2020) and deepened property-based specification discovery (*Return of the EDFH*, Feb 2021).
- **2022-2026 - Beyond F# purism, Oxford teaching and non-BLOBAS domains.** Blog cadence paused for nearly five years (Feb 2021 to Dec 2025) while he focused on conference talks, workshops and teaching Oxford's DDD module. Started framing core NDC talks (*Pipeline-oriented programming*, *Moving IO to the edges*) in C# before F# to reach broader .NET teams. Left X/Twitter for Fosstodon (2023) and Bluesky (Nov 2024). In *Compiled Conversations* (Sep 2025) stressed working with the grain of a language; in *Designing weaving software* (Dec 2025) stress-tested functional DDD outside boring line-of-business apps, endorsing separate domain vs primitive-array rendering models and implementation-layer generics; on Bluesky (Dec 2025 - Feb 2026) met AI spec-regeneration hype with dry skepticism.

### Blind spots and limits

- **BLOBAS bias (self-acknowledged).** Almost all of his canonical examples assume Boring Line Of Business Applications - request/command workflows with modest algorithmic complexity and clean I/O at the edges. Only in Dec 2025 (*Designing weaving software*) did he publicly test his method on a graphical, combinatorial domain, where he had to drop wrapper types inside the rendering subdomain.
- **Pure-sandwich friction on chatty or streaming I/O.** Dependency rejection shines on single-request workflows, but multi-step interactive, streaming or long-running I/O forces awkward multi-layer sandwiches or escalation to Interpreter/Free-monad machinery that he himself calls overkill for most teams (Dec 2020; NDC 2024).
- **ML-family and .NET ergonomic assumptions.** His idioms rely on concise discriminated unions, non-null defaults and Hindley-Milner-style type inference. Translating them into Go, Java, Python or older C# introduces heavy boilerplate that he acknowledges via working with the grain but rarely demonstrates deeply outside C# and F#.
- **Compile-time capabilities are not adversarial security.** In *A functional approach to authorization* (2015), he explicitly disclaims being a security expert and notes that .NET reflection can bypass compile-time capability tokens; his capability designs prevent programmer mistakes, not hostile attackers.
- **Architectural-level distributed systems coverage.** He teaches eventual consistency, events, sagas and toy TLA+ models (such as rolling upgrades), not low-level distributed consensus, production observability, SRE or high-throughput systems tuning.

## Honest Gaps

- **No print page of *Domain Modeling Made Functional* (2018) was verified in this sweep.** Book concepts such as workflows modelled as functions (command in, events out) and Chapter 11-12 persistence/event-sourcing patterns remain paraphrased rather than verbatim quotes. No second edition or new book has been announced as of 2026.
- **Conference talk quotes are auto-caption derived.** Quotes from DotNext 2019, NDC Oslo 2020, the DevTernity recording (uploaded 6 Dec 2023; recall he withdrew from DevTernity 2023 on 26 Nov 2023), NDC Porto 2023, NDC 2024 and NDC London 2025 come from YouTube auto-captions, so punctuation and capitalisation are the caption track's rather than an edited transcript.
- **Hands-on AI coding workflows and agentic engineering (2024-2026) are thin.** Beyond high-level remarks in *Compiled Conversations* Ep. 9 (Sep 2025), a Dec 2025 Bluesky thread comparing AI spec regeneration to a compiler and a Feb 2026 Bluesky joke riffing on Jamie Zawinski's regex line (that telling an LLM to use regular expressions gives you three problems), he has published no essays, talks or walkthroughs on prompting, coding agents, MCP or evals.
- **Modern non-.NET ecosystems (2020-2026) lack primary depth.** Beyond brief 2018 praise for Kotlin and TypeScript and a Feb 2025 Fosstodon reply classifying inter-process queues as non-deterministic I/O behind hexagonal boundaries, he has no substantial published analysis of Rust's borrow checker, modern TypeScript, Effect-TS, Gleam, Elixir, Go or current C# union proposals.
- **Frontend UI architecture and reactive state management are undocumented.** Despite early UX/HCI work and noting in Dec 2025 that he wanted his weaving tool to render SVG in a web app, he has published almost nothing on React, Elm/Elmish, local-first sync or design systems.
- **Systems programming and low-level performance engineering are out of scope.** He defers to measuring hotspots (*Against ROP*) and has no primary body of work on memory layout, SIMD, lock-free structures, GC tuning or embedded/kernel engineering.
- **Engineering management, org scaling and startup strategy are largely silent.** Beyond mentioning Conway's Law in DDD contexts and his satirical Sprightly Software Development posts on Fosstodon (Feb 2023), he has no substantive published writing on hiring, engineering ladders, incident response or fundraising.
- **The 2025-2026 weaving series is incomplete.** *Weaving design, part 2* (28 Dec 2025) promised a Part 3 on parsing text into domain types, which had not been published at the time of this sweep.

## Invocation Lines

- *Arriving from the Isle of Wight with a whiteboard and a railway diagram, Scott Wlaschin asks which illegal states your type system still allows.*
- *He crosses off the word monad on a mock Forbidden Words list, hands you two single-case unions and turns a tangle of null checks into a pipeline.*
- *Before touching your database schema, the author of Domain Modeling Made Functional wants to hear the domain expert describe the events.*
- *Spotting a mock-heavy service class and a `Result` wrapping a panic, he reaches for an impure/pure/impure sandwich and a fail-fast exception.*
- *Somewhere in the background the Enterprise Developer From Hell tries to game your unit tests, while Scott opens a property test and a TLA+ spec.*
