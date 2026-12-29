"""Explains which input actually limits a project's action scores."""


def scoring_note(scored: list[dict], evidence_list: list) -> str:
    """Name the constraint that is ACTUALLY binding for this project.

    The first version of this string blamed the min(1, n/10) term on
    citation count and told the reader to collect more evidence. A reviewer
    pass measured the ceiling and that advice was wrong: every candidate
    showed outcome_certainty = 40.0, which comes from analog_count = 0 (no
    outcome_analog records), not from how many records an action cites.
    With that at zero, no action can exceed a "moderate" verdict however
    much review or pricing evidence is added -- so the advice was
    actionable-sounding and false.
    """
    parts = [
        "Each action is scored over ONLY the evidence it cites, using the section "
        "10/11 arithmetic unchanged. Scores are therefore lower than the project-level "
        "verdict by design -- they measure how well THIS action is evidenced."
    ]
    scorable = [r for r in scored if r.get("scorable")]
    if not scorable:
        return " ".join(parts)

    analog_count = min(
        (r.get("inputs", {}).get("analog_count", 0) for r in scorable), default=0
    )
    certainties = sorted(
        c for c in (r.get("confidence", {}).get("outcome_certainty") for r in scorable)
        if c is not None
    )
    if analog_count == 0:
        held_at = certainties[0] if certainties else "its current value"
        parts.append(
            "BINDING CONSTRAINT: this project has no outcome_analog evidence records, "
            f"which holds outcome certainty at {held_at} for every action. Until "
            "comparable-outcome records exist, no action here can score above a "
            "'moderate' verdict no matter how much review or pricing evidence is "
            "collected -- so a 'low' verdict reflects that gap, not a flaw in the action."
        )
    else:
        parts.append(
            "Citation count is the main lever: the min(1, n/10) term caps an action "
            f"citing k of this project's {len(evidence_list)} records at k/10 of the "
            "achievable evidence strength."
        )
    imputed = sorted({i for r in scorable for i in r.get("imputed_inputs", [])})
    if imputed:
        parts.append(
            f"Some actions have no supporting driver, so their {', '.join(imputed)} falls "
            "back to a neutral default instead of being derived from evidence. Those are "
            "flagged per action -- their expected lift rests partly on that default."
        )
    return " ".join(parts)
