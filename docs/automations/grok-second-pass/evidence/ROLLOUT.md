# Verifying collaborator evidence

A reviewer once treated artwork in a YouTube thumbnail as evidence of the broadcast's participants. Subsequent playback identified people the thumbnail interpretation had missed. The cloud reviewer also encountered a playback restriction that did not affect the human reviewer's session.

The resulting checks separate visual identity, source availability and database completion.

- Record a capture as successful only after the image has been saved. A timeout, an obstructing dialog or an advertisement leaves playback unverified.
- Track every stream in the original review scope, including streams that produce no usable evidence. Completing a partial batch cannot establish full coverage.
- Distinguish a request for an out-of-scope stream from exhaustion of a shared lookup allowance. The former should consume no lookup budget.
- Validate the deployed helper once against the selected runtime before enabling writes. Local fixtures can exercise blocked playback, file errors and batch accounting independently of a live external service.

The [evidence workflow](WORKFLOW.md) defines the observations and completion criteria. The [implementation plan](PLAN.md) describes the limits on discovery and capture.
