/**
 * Build policies for configurations whose command is itself a build tool (Maven,
 * Gradle). Application/Spring Boot configurations build through `prepareJavaLaunch`
 * instead; this only rewrites the command of an already chosen build-tool launch.
 */
import { useBuildModel } from "@/platform/buildModel";
import type { RunConfig } from "@/platform/ipc";

const MAVEN = new Set(["maven"]);
const GRADLE = new Set(["gradle"]);

export function applyBuildPolicyToCommand(config: RunConfig): RunConfig {
  const rebuild = config.buildPolicy === "rebuild";
  if (rebuild && !config.args.includes("clean") && (MAVEN.has(config.kind) || GRADLE.has(config.kind))) {
    // Maven and Gradle both accept the clean task before their other goals.
    config = { ...config, args: ["clean", ...config.args] };
  }
  if (config.buildPolicy === "makeAndContinueOnErrors" && MAVEN.has(config.kind)) {
    const flag = "-Dmaven.compiler.failOnError=false";
    if (!config.args.includes(flag)) config = { ...config, args: [...config.args, flag] };
  }
  const hasSkipTests = (arg: string) => arg === "-DskipTests" || arg.startsWith("-DskipTests=");
  if (useBuildModel.getState().mavenSkipTests && MAVEN.has(config.kind) && !config.args.some(hasSkipTests)) {
    config = { ...config, args: [...config.args, "-DskipTests"] };
  }
  return config;
}
