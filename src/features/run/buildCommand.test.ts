import { afterEach, describe, expect, it } from "vitest";
import { useBuildModel } from "@/platform/buildModel";
import type { RunConfig } from "@/platform/ipc";
import { applyBuildPolicyToCommand } from "./buildCommand";

const cfg = (extra: Partial<RunConfig>): RunConfig => ({
  id: "m",
  name: "m",
  kind: "maven",
  command: "mvn",
  args: ["-B", "spring-boot:run"],
  cwd: null,
  env: {},
  detected: false,
  isTest: false,
  debugAdapter: null,
  ...extra,
});

describe("build policy for build-tool commands", () => {
  it("puts clean first for Maven and Gradle Rebuild", () => {
    expect(applyBuildPolicyToCommand({ ...cfg({ buildPolicy: "rebuild" }), kind: "maven" }).args).toEqual([
      "clean",
      "-B",
      "spring-boot:run",
    ]);
    expect(
      applyBuildPolicyToCommand({ ...cfg({ kind: "gradle", args: ["bootRun"] }), buildPolicy: "rebuild" }).args,
    ).toEqual(["clean", "bootRun"]);
  });

  it("lets Maven continue on compile errors only when asked", () => {
    expect(applyBuildPolicyToCommand({ ...cfg({ buildPolicy: "makeAndContinueOnErrors" }) }).args).toContain(
      "-Dmaven.compiler.failOnError=false",
    );
    expect(applyBuildPolicyToCommand({ ...cfg({ buildPolicy: "make" }) }).args).not.toContain(
      "-Dmaven.compiler.failOnError=false",
    );
  });

  it("leaves Automatic and NoBuild commands alone", () => {
    for (const buildPolicy of ["automatic", "noBuild"] as const)
      expect(applyBuildPolicyToCommand(cfg({ buildPolicy }))).toEqual(cfg({ buildPolicy }));
  });
});

describe("the Maven tool window's Skip Tests toggle", () => {
  afterEach(() => useBuildModel.setState({ mavenSkipTests: false }));

  it("gives Maven runs -DskipTests while it is on", () => {
    useBuildModel.setState({ mavenSkipTests: true });
    expect(applyBuildPolicyToCommand(cfg({})).args).toEqual(["-B", "spring-boot:run", "-DskipTests"]);
  });

  it("leaves Maven runs alone while it is off", () => {
    expect(applyBuildPolicyToCommand(cfg({})).args).toEqual(["-B", "spring-boot:run"]);
  });

  it("does not duplicate a -DskipTests the goals already carry", () => {
    useBuildModel.setState({ mavenSkipTests: true });
    expect(applyBuildPolicyToCommand(cfg({ args: ["package", "-DskipTests"] })).args).toEqual([
      "package",
      "-DskipTests",
    ]);
    expect(applyBuildPolicyToCommand(cfg({ args: ["package", "-DskipTests=false"] })).args).toEqual([
      "package",
      "-DskipTests=false",
    ]);
  });

  it("does not rewrite Gradle runs", () => {
    useBuildModel.setState({ mavenSkipTests: true });
    expect(applyBuildPolicyToCommand(cfg({ kind: "gradle", args: ["bootRun"] })).args).toEqual(["bootRun"]);
  });

  it("combines with Rebuild and continue-on-compile-errors", () => {
    useBuildModel.setState({ mavenSkipTests: true });
    expect(applyBuildPolicyToCommand(cfg({ buildPolicy: "rebuild", args: ["package"] })).args).toEqual([
      "clean",
      "package",
      "-DskipTests",
    ]);
    expect(applyBuildPolicyToCommand(cfg({ buildPolicy: "makeAndContinueOnErrors", args: ["package"] })).args).toEqual([
      "package",
      "-Dmaven.compiler.failOnError=false",
      "-DskipTests",
    ]);
  });
});
