---
name: tripo-studio-mcp
description: Use the connected Tripo Studio MCP to create 3D models from text or images, edit geometry and materials, rig or animate models, import or export files, and track or recover Tripo tasks. Use when the user asks for these workflows in Tripo Studio.
metadata:
  version: "0.1.17"
---

# Tripo Studio MCP

Skill release: 0.1.17

Follow the connected MCP server instructions and tool schemas. Resolve the
references below relative to the installed `SKILL.md` directory.

| Request | Reference |
| --- | --- |
| Four-view modeling, selective part edits, or animated exports | [Workflows](references/workflows.md) |
| Local file transfers or Blender compatibility | [Delivery](references/delivery.md) |
| Credit estimates and plan requirements | [Credit rules](references/credit-rules.md) |

## Follow and finish

| User intent | Where to stop |
| --- | --- |
| Submit only | Return the accepted task ID. |
| Look up a task or check the original after a blocked submission | Report the lookup result, even if pending. |
| Wait for completion | Space out checks within the wait budget. Report the task ID and last status if time runs out. On `success`, deliver only the requested results; on `fail`, `expire`, or `cancel`, report the terminal state and safe error. |
| Deliver an animation | For a standalone clip, return the clip link, filename and expiry. For an animated model, deliver the baked export. |
| Report a blocker or handle `wait_for_service` | State the verified blocker and stop. |

If the connected MCP server recommends a newer release and the local release is older, append one brief note after a normal reply: `Note: Your tripo-studio-mcp Skill (X.Y.Z) is older than the recommended release (A.B.C). Update it through your plugin or skill manager.`

## Help & Support

- [Tripo Studio product documentation](https://www.tripo3d.ai/product-doc) for feature guides and workflows.
- [Tripo Help Center](https://www.tripo3d.ai/help) for troubleshooting, credits and subscriptions.
- [Tripo User Support](mailto:support@tripo3d.ai) for account-specific issues. Include the time, time zone and task ID or error code. Omit credentials, signed links and private assets.
