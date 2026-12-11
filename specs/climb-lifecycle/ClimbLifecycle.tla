---------------------------- MODULE ClimbLifecycle ----------------------------
(***************************************************************************)
(* The /climb run lifecycle: packages/until/lifecycle.mjs step(state,      *)
(* event), as climb-run.mjs drives it.                                     *)
(*                                                                         *)
(* One action per event step() handles (Start, Settled, Measured, Pause,   *)
(* Stop, SessionReset, Compacted, Resume), plus what the world can do      *)
(* around it: the agent edits the working tree, the process crashes, and   *)
(* /until starts or stops.  The in-memory loop exists only while running   *)
(* (climb-run.mjs's apply() drops any other phase); every other phase      *)
(* lives in the plan file on disk.  When a save of that file fails, the    *)
(* plan is also kept in memory (`unsaved`) and resume trusts it over the   *)
(* stale file, until a save lands or the process dies.                     *)
(*                                                                         *)
(* Abstractions: the metric is a choice (keep or reject, target reached    *)
(* or not), trees are a few names, counters the code keeps only for the   *)
(* log (kept, best) are left out.  A settle and the measurement it asks   *)
(* for are one step here; what /climb pause or stop can do in the awaits  *)
(* between them is the handler-interleaving model, not this one.          *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
    MaxAttempts,   \* args.max: the attempt cap
    MinAttempts,   \* args.min: the floor before a reached target counts
    IdleLimit,     \* IDLE_LIMIT in climb.mjs
    Trees,         \* working-tree ids the agent can move between
    WriteCanFail,  \* savePlan swallows a failed write (it warns once)
    CanCrash,      \* the process can die (and forget what it held in memory)
    SeededBug      \* TRUE only in the negative check: an off-by-one idle limit

CONSTANTS NoLoop, NoPlan   \* model values: no loop in memory, no plan on disk

ASSUME MinAttempts \in 1..MaxAttempts /\ IdleLimit \in Nat \ {0}

VARIABLES
    loop,         \* the in-memory loop, or NoLoop
    plan,         \* the plan file on disk, or NoPlan
    pending,      \* the newest plan whose save failed, held in memory, or NoPlan
    tree,         \* the working tree right now
    untilActive,  \* whether an /until loop is running
    truth,        \* ghost: the phase the run is really in, whatever the plan says
    attempts,     \* ghost: attempts measured since this run's Start (stops counting past the cap)
    resurrected   \* ghost: a run was resumed from a phase that is not resumable

vars == <<loop, plan, pending, tree, untilActive, truth, attempts, resurrected>>

Phases    == {"running", "paused", "halted", "done", "capped", "stopped"}
Resumable == {"running", "paused", "halted"}
Finished  == Phases \ Resumable
Events    == {"start", "settled", "measured", "pause", "stop", "session_reset", "compacted", "resume"}

LoopRecs == [iteration: 0..MaxAttempts, idle: 0..IdleLimit, awaitingRevert: BOOLEAN,
             acceptedTree: Trees, treeId: Trees]
PlanRecs == [status: Phases, iteration: 0..MaxAttempts, awaitingRevert: BOOLEAN,
             acceptedTree: Trees, treeId: Trees]

Running == loop # NoLoop

(* The plan resume trusts: the unsaved one when a save failed, else the file. *)
Known == IF pending # NoPlan THEN pending ELSE plan

(* Whether the last plan write landed. *)
planFresh == pending = NoPlan

(* planOf(state) in lifecycle.mjs, cut down to the fields that steer resume. *)
PlanOf(r, status) == [status |-> status, iteration |-> r.iteration,
                      awaitingRevert |-> r.awaitingRevert,
                      acceptedTree |-> r.acceptedTree, treeId |-> r.treeId]

(* savePlan: the write lands, or (when writes can fail) it silently does not and *)
(* the plan is kept in memory (`unsaved` in climb-run.mjs) until a write lands.  *)
Write(r, status) ==
    \/ plan' = PlanOf(r, status) /\ pending' = NoPlan
    \/ WriteCanFail /\ UNCHANGED plan /\ pending' = PlanOf(r, status)

(* move() then apply(): the loop stays in memory only while running; the plan is always written. *)
Move(r, status) ==
    /\ loop' = IF status = "running" THEN r ELSE NoLoop
    /\ truth' = status
    /\ Write(r, status)

-----------------------------------------------------------------------------
(* step() events *)

(* start(): the command handler refuses while either loop runs (climb-run.mjs). *)
Start ==
    /\ ~Running /\ ~untilActive
    /\ LET r == [iteration |-> 0, idle |-> 0, awaitingRevert |-> FALSE,
                 acceptedTree |-> tree, treeId |-> tree]
       IN \E baselineMeetsTarget \in BOOLEAN :
            Move(r, IF baselineMeetsTarget THEN "done" ELSE "running")
    /\ attempts' = 0
    /\ UNCHANGED <<tree, untilActive, resurrected>>

(* idle(): a settle with no attempt to count. *)
Idle(t) ==
    LET count == loop.idle + 1
        r     == [loop EXCEPT !.idle = count, !.treeId = t]
        limit == IF SeededBug THEN count > IdleLimit ELSE count >= IdleLimit
    IN Move(r, IF limit THEN "halted" ELSE "running")

(* measured(): decideClimb is a choice of keep and target-reached. *)
Measure(t) ==
    \E keep, reached \in BOOLEAN :
      LET i      == loop.iteration + 1
          r      == [loop EXCEPT !.iteration = i, !.idle = 0, !.treeId = t,
                                 !.acceptedTree = IF keep THEN t ELSE @,
                                 !.awaitingRevert = ~keep]
          status == IF keep /\ reached /\ i >= MinAttempts THEN "done"
                    ELSE IF i >= MaxAttempts THEN "capped"
                    ELSE "running"
      IN /\ Move(r, status)
         /\ attempts' = IF attempts > MaxAttempts THEN attempts ELSE attempts + 1

(* settled(): the agent tried to stop.  The tree is read only after a completed run. *)
Settled ==
    /\ Running
    /\ \E completed, readable \in BOOLEAN :
         IF ~completed \/ ~readable
           THEN Move(loop, "halted") /\ UNCHANGED attempts
         ELSE IF loop.awaitingRevert
           THEN IF tree # loop.acceptedTree
                  THEN Idle(tree) /\ UNCHANGED attempts
                  ELSE Move([loop EXCEPT !.awaitingRevert = FALSE, !.idle = 0, !.treeId = tree],
                            "running")
                       /\ UNCHANGED attempts
         ELSE IF tree = loop.acceptedTree
           THEN Idle(tree) /\ UNCHANGED attempts
         ELSE Measure(tree)
    /\ UNCHANGED <<tree, untilActive, resurrected>>

(* "measured" only follows a settle's measure effect, so it happens inside Settled; *)
(* on its own, outside a running loop, step() ignores it.                          *)
Measured == ~Running /\ UNCHANGED vars

(* pause: the tree is re-read when it can be. *)
Pause ==
    /\ Running
    /\ \E readable \in BOOLEAN :
         Move(IF readable THEN [loop EXCEPT !.treeId = tree] ELSE loop, "paused")
    /\ UNCHANGED <<tree, untilActive, attempts, resurrected>>

Stop ==
    /\ Running
    /\ Move(loop, "stopped")
    /\ UNCHANGED <<tree, untilActive, attempts, resurrected>>

(* session_start parks a running loop as paused. *)
SessionReset ==
    /\ Running
    /\ Move(loop, "paused")
    /\ UNCHANGED <<tree, untilActive, attempts, resurrected>>

(* compacted only queues a reminder. *)
Compacted == Running /\ UNCHANGED vars

(* resume(): refused while a loop runs, for a finished plan (the unsaved one if a save failed), *)
(* or on a tree the run did not leave. *)
Resume ==
    /\ ~Running /\ ~untilActive
    /\ Known # NoPlan
    /\ Known.status \in Resumable
    /\ tree \in {Known.treeId, Known.acceptedTree}
    /\ LET r == [iteration |-> Known.iteration, idle |-> 0,
                 awaitingRevert |-> Known.awaitingRevert /\ tree # Known.acceptedTree,
                 acceptedTree |-> Known.acceptedTree, treeId |-> tree]
       IN Move(r, "running")
    /\ resurrected' = (resurrected \/ truth \notin Resumable)
    /\ UNCHANGED <<tree, untilActive, attempts>>

-----------------------------------------------------------------------------
(* the world around step() *)

EditTree ==
    /\ \E t \in Trees \ {tree} : tree' = t
    /\ UNCHANGED <<loop, plan, pending, untilActive, truth, attempts, resurrected>>

(* The process dies: the loop and the unsaved plan are gone, the plan file stays as last written. *)
Crash ==
    /\ CanCrash /\ (Running \/ pending # NoPlan)
    /\ loop' = NoLoop
    /\ pending' = NoPlan
    /\ UNCHANGED <<plan, tree, untilActive, truth, attempts, resurrected>>

(* /until refuses while /climb runs (index.ts). *)
UntilStart ==
    /\ ~untilActive /\ ~Running
    /\ untilActive' = TRUE
    /\ UNCHANGED <<loop, plan, pending, tree, truth, attempts, resurrected>>

UntilStop ==
    /\ untilActive
    /\ untilActive' = FALSE
    /\ UNCHANGED <<loop, plan, pending, tree, truth, attempts, resurrected>>

-----------------------------------------------------------------------------
Init ==
    /\ loop = NoLoop
    /\ plan = NoPlan
    /\ pending = NoPlan
    /\ tree \in Trees
    /\ untilActive = FALSE
    /\ truth = "none"
    /\ attempts = 0
    /\ resurrected = FALSE

Next ==
    \/ Start \/ Settled \/ Measured \/ Pause \/ Stop \/ SessionReset \/ Compacted \/ Resume
    \/ EditTree \/ Crash \/ UntilStart \/ UntilStop

(* The agent keeps settling: a running loop is not left waiting forever. *)
Spec == Init /\ [][Next]_vars /\ WF_vars(Settled)

-----------------------------------------------------------------------------
(* Safety *)

TypeOK ==
    /\ loop \in LoopRecs \union {NoLoop}
    /\ plan \in PlanRecs \union {NoPlan}
    /\ pending \in PlanRecs \union {NoPlan}
    /\ tree \in Trees
    /\ untilActive \in BOOLEAN
    /\ truth \in Phases \union {"none"}
    /\ attempts \in 0..MaxAttempts + 1
    /\ resurrected \in BOOLEAN

(* A running loop is always under its cap, and no plan records more than the cap. *)
AttemptsBounded ==
    /\ Running => loop.iteration < MaxAttempts
    /\ plan # NoPlan => plan.iteration <= MaxAttempts

(* One run, across every pause and resume, never measures more than the cap. *)
RunAttemptsBounded == attempts <= MaxAttempts

(* The idle counter stays under its limit while running. *)
IdleBounded == Running => loop.idle < IdleLimit

(* A running loop's plan says running, unless a write failed. *)
PlanMatchesLoop == (Running /\ planFresh) => plan.status = "running"

(* Only a running, paused or halted run is ever continued: done, capped and stopped are final. *)
NoResurrection == ~resurrected

(* /climb and /until never run together. *)
NoTwoLoops == ~(Running /\ untilActive)

-----------------------------------------------------------------------------
(* Liveness *)

(* A running loop always ends up paused, halted, done, capped or stopped (or crashes). *)
Terminates == Running ~> ~Running

=============================================================================
