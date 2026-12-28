# Quick start

Accept any Git ref for staging. Require `refs/heads/main` for production.
This action checks the rule locally without deploying anything.

## 1. Write the action

[Install Hollywood](installation.md) in your project. Save this as
`gha/check-ref.ts`.

```typescript
import {
	action, choiceInput, github, job, stringInput, uses, workflow,
} from "@dedalus-labs/hollywood";

export const checkRef = action({
	name: "Check deployment ref",
	description: "Require the main branch for production.",
	localActionPath: "check-ref",
	inputs: {
		stage: choiceInput({
			description: "Deployment stage.",
			options: ["staging", "production"],
		}),
		ref: stringInput({ description: "Full Git ref." }),
	},
	outputs: {},
	run: async ({ input }) => {
		if (input.stage === "production" && input.ref !== "refs/heads/main") {
			throw new Error(`Production requires refs/heads/main, got ${input.ref}`);
		}
		return {};
	},
});
```

## 2. Test both stages

Run these commands from the project root. Change only the stage.

```bash
npx hollywood run gha/check-ref.ts --export checkRef \
  --with stage=staging --with ref=refs/heads/topic

npx hollywood run gha/check-ref.ts --export checkRef \
  --with stage=production --with ref=refs/heads/topic
```

The first command succeeds. The second exits 1 with
`Production requires refs/heads/main, got refs/heads/topic`.
Change the production ref to `refs/heads/main` and it passes.

Try `--with stage=prod`. Hollywood rejects the unknown choice before
`run` starts. Test every value your workflow passes to the action.

## 3. Call the action from one job

Append this workflow to `gha/check-ref.ts`. The job checks out the repository
first so GitHub can load the local action.

```typescript
export const check = workflow({
	name: "Check production ref",
	on: { workflow_dispatch: {} },
	permissions: { contents: "read" },
	jobs: {
		verify: job({
			"runs-on": "ubuntu-latest",
			steps: [
				{ uses: "actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10" },
				uses(checkRef, {
					name: checkRef.name,
					with: { stage: "production", ref: github.ref },
				}),
			],
		}),
	},
});
```

## 4. Generate and bundle

```bash
npx hollywood generate
npx hollywood build
```

Check that `.github/workflows/check-ref.yml` uses `./.github/actions/check-ref`.
GitHub runs the ES module at `.github/actions/check-ref/dist/index.js`.
If your project sets `"type": "commonjs"`, save this as
`.github/actions/check-ref/package.json` to enable ES modules for this action only.

```json
{ "type": "module" }
```

Run the bundle with Node 24. Expect exit 0.

```bash
INPUT_STAGE=production INPUT_REF=refs/heads/main node .github/actions/check-ref/dist/index.js
```

Commit the TypeScript source, generated workflow and action directory.
Include `dist/index.js` even if your project ignores `dist/`.

For an action that publishes an image, see [Publish a container image](../recipes/publish-container-image.md).
