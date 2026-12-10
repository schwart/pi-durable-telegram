----------------------------- MODULE LaneBot -----------------------------
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS BreakCommit, LeakMachine, ReplayActivity, DropActivity
Owner == {1, 3}  \* Private text and a callback from the owner.
Updates == 1..3  \* Update 2 belongs to someone outside the allow-list.
Machine == 4

Notes == {1, 2}
ActivityStates == {"new", "pending", "armed", "sent", "reported", "lost"}

VARIABLES enabled, offset, admitted, deliveries, sends, machineRan, activity, note, accepted, emitted, retries
ingress == <<enabled, offset, admitted, deliveries, sends, machineRan>>
activityVars == <<activity, note, accepted, emitted, retries>>
vars == <<ingress, activityVars>>

Init == /\ enabled = FALSE
        /\ offset = 1
        /\ admitted = <<>>
        /\ deliveries = {}
        /\ sends = {}
        /\ machineRan = FALSE
        /\ activity = FALSE
        /\ note = [i \in Notes |-> "new"]
        /\ accepted = {}
        /\ emitted = [i \in Notes |-> 0]
        /\ retries = [i \in Notes |-> 0]

Commit ==
    /\ enabled /\ offset \in Updates
    /\ offset' = offset + 1
    /\ IF offset \in Owner
          THEN /\ admitted' = Append(admitted, offset)
               /\ deliveries' = IF BreakCommit THEN deliveries ELSE deliveries \cup {offset}
          ELSE UNCHANGED <<admitted, deliveries>>
    /\ UNCHANGED <<enabled, sends, machineRan, activityVars>>

Send ==
    /\ enabled
    /\ \E id \in deliveries \ sends : sends' = sends \cup {id}
    /\ UNCHANGED <<enabled, offset, admitted, deliveries, machineRan, activityVars>>

RunMachine ==
    /\ ~machineRan
    /\ machineRan' = TRUE
    /\ sends' = IF LeakMachine /\ enabled THEN sends \cup {Machine} ELSE sends
    /\ UNCHANGED <<enabled, offset, admitted, deliveries, activityVars>>

Toggle == /\ enabled' = ~enabled
          /\ UNCHANGED <<offset, admitted, deliveries, sends, machineRan, activityVars>>

ToggleActivity == /\ activity' = ~activity
                  /\ UNCHANGED <<ingress, note, accepted, emitted, retries>>

Record(i) ==
    /\ activity /\ note[i] = "new"
    /\ accepted' = accepted \cup {i}
    /\ note' = [note EXCEPT ![i] = "pending"]
    /\ UNCHANGED <<ingress, activity, emitted, retries>>

Arm(batch) ==
    /\ activity /\ batch # {}
    /\ \A i \in batch : note[i] = "pending"
    /\ \A i \in Notes : note[i] # "armed"
    /\ note' = [i \in Notes |-> IF i \in batch THEN "armed" ELSE note[i]]
    /\ UNCHANGED <<ingress, activity, accepted, emitted, retries>>

Finish(i, delivered, receipt) ==
    /\ note[i] = "armed"
    /\ emitted[i] < 2
    /\ emitted' = [emitted EXCEPT ![i] = @ + (IF delivered THEN 1 ELSE 0)]
    /\ note' = [note EXCEPT ![i] = IF receipt THEN "sent"
                                    ELSE IF ReplayActivity THEN "pending"
                                    ELSE IF DropActivity THEN "lost"
                                    ELSE "reported"]
    /\ UNCHANGED <<ingress, activity, accepted, retries>>

RateLimited(i) ==
    /\ note[i] = "armed" /\ retries[i] < 2
    /\ retries' = [retries EXCEPT ![i] = @ + 1]
    /\ note' = [note EXCEPT ![i] = "pending"]
    /\ UNCHANGED <<ingress, activity, accepted, emitted>>

\* A crash before commit, an old update, and a polling conflict leave the journal intact.
Retry == UNCHANGED vars
Next == Commit \/ Send \/ RunMachine \/ Toggle \/ Retry \/ ToggleActivity
        \/ (\E batch \in SUBSET Notes : Arm(batch))
        \/ (\E i \in Notes : Record(i) \/ RateLimited(i)
             \/ Finish(i, TRUE, TRUE) \/ Finish(i, TRUE, FALSE) \/ Finish(i, FALSE, FALSE))

Seen == {admitted[i] : i \in DOMAIN admitted}
AtomicOffset == /\ Seen = {id \in Owner : id < offset}
                /\ Seen = deliveries
                /\ Len(admitted) = Cardinality(Seen)
OnlyOwnerReplies == sends \subseteq deliveries
NoDuplicateActivity == \A i \in Notes : emitted[i] <= 1
ActivityAccounted ==
    /\ note \in [Notes -> ActivityStates]
    /\ accepted = {i \in Notes : note[i] \in {"pending", "armed", "sent", "reported"}}
=============================================================================
