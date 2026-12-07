# Roles: who may do what to a brain

Every `/api/v1/*` request and every MCP call acts as exactly one user, and that
user comes from the credential. Since F29 the credential also carries a role,
and the role decides what the caller can reach, on REST and MCP alike. The code
is `src/core/caller.ts`; the design and its reviews are in the F29 state entry.

## The registry

`DEMIURGE_CLIENT_TOKENS` is a JSON array. Each entry is
`{"token": ..., "userId": ..., "role": ..., "name": ...}`.

- `role` is required: `tenant`, `agent` or `reviewer`. There is no default. An
  entry with no role stops the boot, because either default would be wrong:
  `tenant` grants review by omission, and `agent` silently turns a live tenant's
  writes into proposals.
- `userId` may not be `system`. That partition is the operator's.
- A token may not equal the API key or the admin token, and may not be listed
  twice.
- `name` is optional and says which holder of the role this is (a reviewer's
  name). It is written into audit details.

The shared API key, the admin token and the stdio transport are the operator.

## What each role reaches

| role | for | reaches |
|---|---|---|
| `operator` | the deployment | everything |
| `tenant` | a brain whose credential a human holds | everything a client token reached before roles: read, write, and review of its own quarantine |
| `agent` | a brain whose credential a model holds | `memory_search`, `memory_add` (stored as a proposal), `memory_get_config`; on REST, search and the memory POST |
| `reviewer` | whoever reviews one brain | `review_list`, `review_decide`, `memory_confirm`, `memory_reject`, `proposal_list`, `proposal_decide`, and their REST routes |

## Why an agent is not a tenant

An agent takes in outside content: web pages, documents, tool results. Text it
reads can lead it to make any call its credential allows. So an agent
credential:

- sets none of its own trust inputs. Its `memory_add` stores a proposal: the
  claim and the subject, in `memory_proposals`. `source`, `confidence`,
  `isInhibitory`, `validFrom`, tags and the rest are not read and not kept. No
  memory row, vector, triple, tag or STONE message exists for a proposal.
- cannot read unapproved rows: get, export, history, tags and the review queue
  are not its to call.
- cannot change, reject or delete an approved fact, and cannot write a temporal
  event or a preference.
- searches with no conversation id, no clock override and no STONE store.

What an agent proposes becomes a memory only when a reviewer, the brain's
tenant or the operator accepts it with `proposal_decide`. The decision names
the hash of the text that was read, so it applies to that text and no other.
Accept runs the ordinary write, in the reviewer's name, and returns what that
write did.

### What a proposal may keep

Proposal rows are text a model wrote, in a file every tenant shares, so every
byte one can hold has a bound and the store enforces it.
`src/repository/sqlite/proposal-bounds.ts` names a maximum size for every
column of `memory_proposals`, and two triggers generated from that table refuse
an insert or an update that would store more, whichever statement issued it. A
claim or an edited claim is at most 2000 characters, a subject 500 and a
decision reason 1000; a longer reason is refused, not cut. One row holds at most
24,320 bytes.

Every row of a brain is in one bounded place. At most 500 are waiting: pending,
or accepted with the write not yet landed. At most 200 are declined, and those
keep no claim or subject text. The rest are tied to the memory they became and
are erased with it. An accept that died before it wrote goes back to pending
after five minutes, so a reviewer sees it again and can decide it.

## Why a reviewer cannot touch an approved fact

Two of the three intended holders of a reviewer token are models, and a
reviewer reads the text it reviews. So the reviewer role decides what is
waiting for a decision, quarantined rows and pending proposals, and nothing
else: it cannot correct, delete or reject a row that is already approved, and
it cannot search or write. A reviewer token is bound to the `userId` of the
brain it reviews and must be a different secret from that brain's agent token.

## What roles do not do

A `tenant` credential, the shared key and the admin token are each a trusted
writer and a reviewer at once. Give none of them to anything a model drives: a
brain is protected only if its agent holds an `agent` token and nothing
stronger. Roles do not review what a trusted credential writes.
