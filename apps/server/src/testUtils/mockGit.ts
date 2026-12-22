import * as Layer from "effect/Layer";

import * as GitManager from "../git/GitManager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

export type MockedGit = GitVcsDriver.GitVcsDriver["Service"] & GitManager.GitManager["Service"];

/** The Git driver and manager with only these methods; calling another one dies. */
export const mockGit = (git: Partial<MockedGit>) =>
  Layer.merge(Layer.mock(GitVcsDriver.GitVcsDriver)(git), Layer.mock(GitManager.GitManager)(git));
