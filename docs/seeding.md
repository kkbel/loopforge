# Scoped scenario fixtures

Register fixtures in the trusted project adapter. The CLI supplies a scenario
name and a resource allocation. A separate operator lookup must resolve the
active, unexpired test lease and its assigned tenant and identity. Never
derive that authority from command arguments or a candidate checkout.

```js
const { createSeededRunner } = require("@loopforge/project-adapters");

exports.resourceKinds = ["port", "db-schema"];
exports.resourceProvider = isolatedServiceProvider;

const fixtureConfig = {
  fixtures: { "member-home": "premium-member" },
  async resolveScope({runId}) {
    const lease = await operator.activeLease(runId);
    if (lease.state !== "active" || !(Date.parse(lease.expiresAt) > Date.now())) {
      throw new Error("inactive lease");
    }
    const user = await operator.testIdentity(lease.identity);
    return {
      ...lease.identity, environment: "isolated-test",
      schema: lease.allocations["db-schema"],
      tenantId: user.tenantId, identityId: user.identityId
    };
  },
  provider: {
    async seedState(ticket, {signal}) {
      await operator.insertTestMembership(ticket, {signal});
      return {namespace:ticket.namespace, receiptId:ticket.receiptId};
    },
    async resetState(ticket) {
      await operator.removeTestMembership(ticket);
    }
  }
};

exports.run = createSeededRunner({
  ...fixtureConfig,
  run: context => operator.runScenario(context, context.seed.headers)
});
exports.cleanContext = createSeededRunner({
  ...fixtureConfig,
  run: context => operator.captureColdScenario(context, context.seed.headers)
});
```

`operator` and `isolatedServiceProvider` are trusted project integrations.
Register the verified fixture names, implement the two database operations
and route the two supplied headers only to the isolated backend. Both warm
and cold stages create their own data and reset before returning. No fixture
is assumed to survive a stage boundary.

The runner checks repository, worktree, product, run ID and the exact
`lf_<24 lowercase hex digits>` schema allocated to the lease. It also checks
any supplied environment, worker, identity, tenant and namespace. Only
`local-test` and `isolated-test` are supported. `context.seed` contains the
fixture name, namespace, unique receipt ID and `X-Harness-Schema` and
`X-Harness-Tenant` headers. The backend must validate ownership before using
these headers; they are routing metadata, not authentication.

The immutable ticket is reserved **before** the first write. Persist its
`namespace` and `receiptId` together with the rows created for this fixture.
Use transactions or an idempotent cleanup by both values within the allocated
schema. Never truncate a shared table. Both `seedState` and `resetState`
must await their database operations. Cleanup can run after a partial seed
and must succeed when there are no matching rows.

The wrapper resets even on an exception, cancellation or mismatched receipt.
It never passes an aborted scenario signal into reset. If reset throws or
reports failure, the run fails with `SCENARIO_RESET_FAILED`, and that runner
refuses further attempts on the dirty schema. Recover using the original
lease and ticket, then provision a fresh lease. The lower-level
`createScenarioStateProvider` also accepts the minimal
`{productId, worktreeId, fixtureName, identityId}` contract. Its receipts
belong to the issuing adapter and can be redeemed only once. Use the
scoped runner for automatic cleanup after partial writes.

## PostgreSQL acceptance

Use an already cached official PostgreSQL image. On Windows the script uses
Docker in the default WSL distribution. No database URL is accepted.

```sh
pnpm --filter @loopforge/resource-manager build
pnpm --filter @loopforge/project-adapters test
node packages/project-adapters/scripts/accept-seeding.mjs postgres:15-alpine
```

The script creates a fresh lease and network-isolated PostgreSQL service,
checks the immutable container ID and ownership labels, inserts and reads a
test membership, then checks reset after success, a failed business assertion
and a partial seed. It refuses a wrong namespace, product or schema before
writing. An unrelated row must survive all three resets. Finally it releases
the service and verifies that the resource manager deletes the lease.
