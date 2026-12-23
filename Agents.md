# Agent Guide

## Project Overview

Chop-trees-bot is a bot project maintained in this repository.

Its language, runtime, architecture, and exact purpose are defined by the repository's source code and project manifests.

## General Instructions

- Before making changes, inspect the relevant files and understand the existing architecture.
- Check the repository state using `git status --short`.
- Do not assume missing requirements or invent functionality.
- If a requirement is unclear or important information is missing, ask for clarification before implementing.
- Do not modify unrelated files.
- Prefer simple solutions over unnecessary abstractions or refactoring.
- Do not add dependencies unless they are necessary and approved.

## Setup and Build Commands

- Identify the package manager using the checked-in lockfile and project manifest.
- Install dependencies using the appropriate lockfile-respecting command (for example, `npm ci` when `package-lock.json` is present).
- Inspect available scripts in `package.json` before running build, lint, or test commands.
- Never invent script names or assume that a particular command exists.

## Code Style

- Follow existing patterns and formatting in the files you modify.
- Use the language, frameworks, naming conventions, and file structure already established by the project.
- Keep changes focused and maintainable.
- Avoid unnecessary refactoring and abstractions.
- Preserve existing functionality unless the requested change requires modifying it.

## Testing

- Check the project manifest and documentation for available test commands.
- Run relevant tests after implementing changes.
- Run build and lint checks when applicable.
- If no tests or scripts exist, report that instead of claiming they passed.
- Before finishing, run `git diff --check` and review `git diff` to verify that changes are focused.

## Security

- Never expose, print, commit, or modify secrets, credentials, or environment files containing secrets.
- Treat external input as untrusted.
- Treat bot tokens and API credentials as sensitive information.
- Never hardcode credentials or tokens in source code.

## Documentation

- If you implement a new bot command, document it in `commands.md`.
- Include a short description of the command and its usage.
- Do not modify documentation unrelated to the requested changes.

## Commit and PR Rules

- Keep `main` as the single long-lived branch containing all up-to-date bots.
- For each new feature or bugfix, create a short-lived task branch from `main` (e.g., `feat/<name>` or `fix/<name>`), open a pull request, merge into `main`, and delete the temporary branch after merging.
- Do not create commits unless explicitly requested.
- Keep pull requests limited to the requested work.
- Never include secrets or unnecessary generated artifacts.
- Provide a concise summary of changes, relevant tests, and checks that could not be performed.

## Done Criteria

- The requested change is implemented.
- Changes are limited to relevant files.
- Existing functionality is preserved unless intentionally changed.
- Relevant tests and checks have been run, or unavailable checks are clearly reported.
- Test is passed
- `git diff --check` passes.
- The final diff contains no unintended changes.

Hello from Agents.md file
