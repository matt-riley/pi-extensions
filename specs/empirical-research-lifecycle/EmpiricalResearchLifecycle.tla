----------------------- MODULE EmpiricalResearchLifecycle -----------------------
(***************************************************************************)
(* The /empirical-research run lifecycle:                                  *)
(* packages/agents/research-lifecycle.mjs step(state, event).              *)
(*                                                                         *)
(* Models throwaway worktree creation and cleanup across normal finishes,  *)
(* interrupts, and errors so no terminal state can ever leak a worktree.   *)
(***************************************************************************)

EXTENDS Naturals

CONSTANTS
    SeededBug       \* TRUE injects a bug where Interrupt skips worktree cleanup.

VARIABLES
    phase,          \* "idle" | "loading" | "experimenting" | "checking" | "judging" | "cleaning" | "done" | "interrupted" | "failed"
    allowExperiments,
    hasWorktree,    \* BOOLEAN: whether a throwaway worktree exists on disk
    pendingOutcome, \* "none" | "done" | "interrupted" | "failed"
    verdict,        \* "none" | "proceed" | "dont-proceed" | "cant-tell"
    resurrected     \* BOOLEAN: latched TRUE if a terminal phase ever changes

vars == <<phase, allowExperiments, hasWorktree, pendingOutcome, verdict, resurrected>>

Phases == {"idle", "loading", "experimenting", "checking", "judging", "cleaning", "done", "interrupted", "failed"}
TerminalPhases == {"done", "interrupted", "failed"}
Outcomes == {"none", "done", "interrupted", "failed"}
Verdicts == {"none", "proceed", "dont-proceed", "cant-tell"}

Init ==
    /\ phase = "idle"
    /\ allowExperiments \in BOOLEAN
    /\ hasWorktree = FALSE
    /\ pendingOutcome = "none"
    /\ verdict = "none"
    /\ resurrected = FALSE

Start ==
    /\ phase = "idle"
    /\ phase' = "loading"
    /\ UNCHANGED <<allowExperiments, hasWorktree, pendingOutcome, verdict, resurrected>>

FilesLoadedOk ==
    /\ phase = "loading"
    /\ IF allowExperiments
       THEN /\ phase' = "experimenting"
            /\ UNCHANGED <<allowExperiments, hasWorktree, pendingOutcome, verdict, resurrected>>
       ELSE /\ phase' = "checking"
            /\ UNCHANGED <<allowExperiments, hasWorktree, pendingOutcome, verdict, resurrected>>

FilesLoadedFail ==
    /\ phase = "loading"
    /\ phase' = "done"
    /\ verdict' = "cant-tell"
    /\ UNCHANGED <<allowExperiments, hasWorktree, pendingOutcome, verdict, resurrected>>

CreateWorktree ==
    /\ phase = "experimenting"
    /\ allowExperiments = TRUE
    /\ hasWorktree = FALSE
    /\ hasWorktree' = TRUE
    /\ UNCHANGED <<phase, allowExperiments, pendingOutcome, verdict, resurrected>>

ChecksRecordedFromExperiment ==
    /\ phase = "experimenting"
    /\ phase' = "checking"
    /\ UNCHANGED <<allowExperiments, hasWorktree, pendingOutcome, verdict, resurrected>>

FinishExperiment ==
    /\ phase = "checking"
    /\ phase' = "judging"
    /\ UNCHANGED <<allowExperiments, hasWorktree, pendingOutcome, verdict, resurrected>>

ComputeVerdict ==
    /\ phase = "judging"
    /\ \E v \in {"proceed", "dont-proceed", "cant-tell"}:
        /\ verdict' = v
        /\ IF hasWorktree
           THEN /\ phase' = "cleaning"
                /\ pendingOutcome' = "done"
           ELSE /\ phase' = "done"
                /\ pendingOutcome' = "none"
    /\ UNCHANGED <<allowExperiments, hasWorktree, resurrected>>

InterruptOrError ==
    /\ phase \in {"loading", "experimenting", "checking", "judging"}
    /\ \E outcome \in {"interrupted", "failed"}:
        IF hasWorktree /\ ~SeededBug
        THEN /\ phase' = "cleaning"
             /\ pendingOutcome' = outcome
        ELSE /\ phase' = outcome
             /\ pendingOutcome' = "none"
    /\ UNCHANGED <<allowExperiments, hasWorktree, verdict, resurrected>>

CleanWorktree ==
    /\ phase = "cleaning"
    /\ hasWorktree = TRUE
    /\ hasWorktree' = FALSE
    /\ phase' = IF pendingOutcome \in TerminalPhases THEN pendingOutcome ELSE "interrupted"
    /\ pendingOutcome' = "none"
    /\ UNCHANGED <<allowExperiments, verdict, resurrected>>

StutterTerminal ==
    /\ phase \in TerminalPhases
    /\ UNCHANGED vars

Next ==
    \/ Start
    \/ FilesLoadedOk
    \/ FilesLoadedFail
    \/ CreateWorktree
    \/ ChecksRecordedFromExperiment
    \/ FinishExperiment
    \/ ComputeVerdict
    \/ InterruptOrError
    \/ CleanWorktree
    \/ StutterTerminal

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

-----------------------------------------------------------------------------
(* Safety *)

TypeOK ==
    /\ phase \in Phases
    /\ allowExperiments \in BOOLEAN
    /\ hasWorktree \in BOOLEAN
    /\ pendingOutcome \in Outcomes
    /\ verdict \in Verdicts
    /\ resurrected \in BOOLEAN

(* No terminal phase ever leaves a throwaway worktree behind. *)
NoLeakedWorktree ==
    phase \in TerminalPhases => ~hasWorktree

(* Worktrees are never created when allowExperiments is FALSE. *)
NoWorktreeWhenDisallowed ==
    ~allowExperiments => ~hasWorktree

(* Cleaning phase always has a worktree to remove. *)
CleaningHasWorktree ==
    phase = "cleaning" => hasWorktree

(* Terminal states are final. *)
NoResurrection == ~resurrected

-----------------------------------------------------------------------------
(* Liveness *)

(* Any created worktree is eventually cleaned up. *)
WorktreeEventuallyCleaned == hasWorktree ~> ~hasWorktree

(* An active run eventually reaches a terminal phase. *)
Terminates == (phase # "idle") ~> (phase \in TerminalPhases)

=============================================================================
