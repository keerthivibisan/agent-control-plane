# Guarantee verbatim ticket delivery to helpers

Proposed for maintainer review under AGENTS.md §5.

Pattern 6 currently asks the lead to copy the ticket. A lead can paraphrase or omit a requirement.
The server already has the owner’s ticket and can supply the exact text itself.

## Proposed contract change

In `packages/core/src/workspace/workflow-graph.ts`, add the following field to both
`HelperNodeSchema` and `HelperPoolNodeSchema`.

```diff
   canStartHelpers: z.boolean(),
+  verbatim: z.boolean().optional(),
```

Carry the flag through `compileWorkflow` to `ProgramHelperNode`.

```diff
   canStartHelpers: boolean;
+  verbatim?: boolean;
```

Absent or false preserves existing behavior. No new template ID or database migration is needed.
The graph API, stored graphs and run snapshots use these schemas. Older servers can drop unknown
fields, so the web editor and server should ship together.

## Acceptance criteria

- The web editor offers the option on named helpers and pools. Pattern 6 enables it and
  tells the lead to supply only the assigned step and context.
- For enabled ticket helpers the server includes the title and description as stored at run
  start, preserving whitespace. It separates the lead's task under a Context heading. No new
  prompt storage or logging. Preserve the branch rules and work report instructions.
- Test a paraphrasing fake lead, empty descriptions, Unicode, nested helpers, rework and
  disabled nodes. Direct reviewer rework keeps standard redaction and length limits.
- This guarantees delivery of the ticket text. It cannot guarantee a model follows it.
