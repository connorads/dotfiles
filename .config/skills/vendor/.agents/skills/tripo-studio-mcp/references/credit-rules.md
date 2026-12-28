# Feature entitlements and credit rules

Use these values as reference estimates. Check [Tripo Studio](https://studio.tripo3d.ai/) for current plan terms and account allowances. The connected tool catalogue defines which operations are available.

- Check the plan, feature restrictions, base credits and add-ons together. A missing price does not establish that an operation is free.
- **MCP boundary:** MCP operates on personal accounts only (no Team plan) and does not provide Studio free trials or free retries.
- An operation that consumes no credits can still require membership, export quota or storage capacity.
- If an applicable cost or entitlement is unclear, explain what needs verification before estimating an account-specific charge.

## Modeling base credits

These rows describe the base operation, before applicable add-ons. “Paid plans”
refers to Starter, Pro, Advanced and Max;
permissions and allowances are not evidence of the current account's tier.

| Operation | Reference base credits | Plan conditions |
| --- | --- | --- |
| HD v3.5 (`v3.5-20261108`) from text | 35 | Basic and paid plans marked available |
| Single-image HD v3.5 (`v3.5-20261108`) | 30 | Basic and paid plans marked available |
| Multiview HD v3.5 (`v3.5-20261108`) | 30 | Basic unavailable; paid plans available |
| HD v2.5/v3.0/v3.1 from text | 20 | Basic and paid plans marked available |
| Single-image HD v2.5/v3.0/v3.1 | 15 | Basic and paid plans marked available |
| Multiview HD, same three versions | 15 | Basic unavailable; paid plans available |
| Smart Mesh P1 from text | 40 | Basic and paid plans marked available |
| Single-image Smart Mesh P1 | 35 | Basic and paid plans marked available |
| Multiview Smart Mesh P1 | 35 | Basic unavailable; paid plans available |
| Text, image or multiview Smart Mesh P2 | 100 | Paid plans available; Basic unavailable on MCP (no free trials via MCP) |

For `tripo_text_to_model`, the listed base price includes the text prompt.
Use P1/P2 aliases only when supported by the connected schema; see
[Generation](workflows.md). Do not assume a trial is unused or that an account
can afford the listed cost.

## Options and processing rules

| Feature | Documented credits | Conditions and interpretation |
| --- | --- | --- |
| 2K texture | 10 | Base texture item, not the modeling base price |
| 4K texture | Additional 10 on 2K | Texture component totals 20 when that combination applies |
| 8K texture | Additional 20 on 2K | Texture component totals 30 when applicable; eligibility/trial notes conflict, so do not promise a plan's access |
| HD generation quads | Additional 5 | Listed for those HD versions; do not apply automatically to P1/P2 |
| HD detailed geometry | 15 | Applies to detailed geometry when supported by the selected model version |
| Part generation | 30 | Member feature (Basic unavailable on MCP; no free trials via MCP). May apply in addition to generation. MCP requires texture=false |
| Segmentation | 40 | Member feature (Basic unavailable on MCP; no free trials via MCP) |
| Triangle retopology | 5 | Distinguish from smart low-poly |
| Quad retopology | Additional 5 on triangle retopology | 10 total for the two retopology components when applicable |
| Smart low-poly P1.0 (`P-v3.0-20260909`, default) | Additional 30 on 5/10 topology base | Total 35 (triangles) / 40 (quads) before Smart UV; charged once (mutually exclusive with P2.0); Basic+ available using credits when `smart_uv=false` |
| Smart low-poly P2.0 (`P-v4.0-20261209`) | Additional 30 on 5/10 topology base | Total 35 (triangles) / 40 (quads) before Smart UV; charged once (mutually exclusive with P1.0); Starter+ paid subscribers only (Basic unavailable); defaults to 10000 faces when `face_limit` is omitted |
| Smart UV (`smart_uv=true`) | Additional 20 on Smart low-poly | Applies when Smart Mesh / Smart low-poly is enabled (e.g., triangle P1.0/P2.0 + Smart UV = 55; quad P1.0/P2.0 + Smart UV = 60); Pro/Advanced/Max only (Basic/Starter unavailable) |
| Texture style reference | 5 | Separate option; do not apply without that option |
| PBR | 5 | Feature rule, not the total cost of a larger workflow |
| Rigging/animation | 20 | Do not apply this row to every motion or retarget request |
| Motion generation | 20 | The reference does not specify per-request, per-segment or duration-based units; do not invent them |
| Motion retarget | 10 per task | Reference estimate based on observed live retarget billing; confirm current plan terms and actual charges in Studio rather than assuming retargeting is free |
| Image upscale | 10 per image | Basic unavailable; Starter/Pro/Max shown available; Check Advanced eligibility in Studio |
| UV generation | 20 for Pro/Advanced/Max | Basic/Starter unavailable on MCP (no free trials or free retries via MCP) |
| Texture upscale | 10 | Member feature with 8K-only-Max note; Confirm the applicable option and total in Studio |

Check current Studio terms for 8K eligibility and trial allowances.

## Explicitly non-credit features

| Feature | Product rule | MCP or entitlement boundary |
| --- | --- | --- |
| Manual part completion | No credits; all plans marked available | Do not assume the AI completion tool is this manual feature |
| AI completion | No credits; Basic unavailable | Check eligibility for the specific operation in Studio |
| Own-model export | No credits, with plan limits | Basic: HD v2.5 only, up to 15 models/month. Starter download row: 45/month; higher plans unlimited. Remaining quota is unknown |
| Image multiview | No credits; member feature | Distinct from multiview-to-model, which consumes modeling credits |
| Image split | No credits; member feature | Basic unavailable, not unrestricted free use |
| Model import | No credits; listed plans available | Storage/asset eligibility still apply; not proof of import success |

Rows absent from this reference do not default to free. Do not apply a UI-only
feature rule to an unrelated MCP tool merely because the names resemble one
another. Other export sources, public models, retry types and plan-specific
exceptions can have different rules.

## Answering a cost question

For “P2 with textures, about how many credits; do not generate,” explain that
the documented modeling base is **100 credits**, with applicable texture charges
and membership/trial conditions. If texture resolution is unspecified, do not
invent one to give a single total. State that this is a reference rule, not the
account's final charge, then stop without tools or a submission offer.

For HD v3.1 with only a 2K texture, estimate **30 credits** from text (20 + 10)
or **25 credits** from a single image (15 + 10). If the input is unspecified,
give both estimates or ask which input the user will provide.
A hard account-specific spending cap still needs verification/enforcement that
this static reference cannot provide. Monthly plan credit grants are allocations,
not the user's current balance; they cannot establish whether a write is affordable.
