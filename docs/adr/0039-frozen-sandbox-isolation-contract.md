# ADR-0039 — Frozen sandbox isolation contract

- **Status:** accepted
- **Date:** 2026-12-04

## Context

Frozen execution checks the container's launch identity and isolation before starting a candidate and rechecks them during controlled execution and after completion. Providers need a shared way to check a normalized inspection against the policy requested for one invocation.

## Decision

Every sandbox provider that declares frozen execution support must implement `FrozenIsolationPolicy`. The provider maps runtime inspection into `FrozenContainerInspection` and supplies a complete expected policy, including the per-invocation identity and command. Call `assertPolicy(policy, inspection)` at the launch and subsequent verification gates, and check lifecycle status and exit code at their existing gates. Reported mounts must be in the policy allowlist. The policy also matches the complete declared tmpfs configuration.

Docker uses `DOCKER_FROZEN_ISOLATION_POLICY` for its default isolation and command prefix. Docker-specific checks that run before normalization, including checks for added capabilities and attached devices, remain at the provider boundary.

## Validation

The contract has a provider-independent unit test. The Docker frozen-execution tests continue to exercise startup, controlled observation, completion, and rejection of policy drift.
