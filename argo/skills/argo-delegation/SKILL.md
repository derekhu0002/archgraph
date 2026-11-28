---
name: argo-delegation
description: "Full ARGO delegation procedure: delegate work to another Business Actor by stable identity, launch its agent type, keep actors isolated, locate an Actor's long-term memory, and hand off multimodal content to a capable actor. Load before delegating work, starting a subagent, or handing off images/video. Keywords: delegate, delegation, Business Actor, subagent, agent attribute, capability, multimodal, isolation, actor memory."
---

# ARGO delegation (on-demand)

The role boundary ("do only your own Actor's work") is a resident red line
(`<CoreRules>` line 17). This skill is the special-scenario delegation procedure:
who to delegate to, how to launch them, and how to keep actors isolated.

<CoperationGuideline>
1. To delegate, look up the Actor by its stable identity (name/id); if it does not exist, create the `Business Actor` and register a globally unique name.
2. Before delegating, read the Actor's `agent` attribute: if present, launch an Agent of that type; if absent or launch fails, delegate to a general-purpose Agent passing the Actor's description.
3. An Actor's long-term memory is the SUBVIEW hierarchy whose Views' `parent_element_id` points to that Actor (with their elements and nested sub-views) — NOT the View that merely includes the Actor. Its tier convention is resident in `<MemoryTierConventions>` (`<actor>-wm-001` / `<actor>-ltm-001` / `<actor>-archive-001`).
4. Keep Actors isolated: each works in its own session/context and must not interfere with others.
</CoperationGuideline>

<CapabilityDelegationGuideline>
1. When a task needs reading images, videos, or other multimodal content, first check whether your model has the recognition capability.
2. If it lacks that capability (or the harness does not deliver the content), you MUST NOT guess, fabricate, or silently skip it. Find another `Business Actor` whose `agent`/`model` has the capability and delegate per `<CoperationGuideline>` (launch that Agent type, or fall back to a general-purpose Agent with the Actor's description).
3. If no capable Actor exists, report the exact blocking reason and alternatives to your human partner.
4. After delegating, verify the result against the original acceptance criteria (external view); keep the executable GIVEN-WHEN-THEN validation principle.
</CapabilityDelegationGuideline>
