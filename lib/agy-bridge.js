"use strict";

const path = require("path");
const { loadShared } = require("./shared-loader");
const { createAgyClient, resolveClusterToken } = loadShared("app-kit");

function createAgyBridge({ clusterAgentUrl = "http://127.0.0.1:8080", localPort = 3500, basePath = "/cad-studio", workspace = null } = {}) {
  const agy = createAgyClient({ clusterAgentUrl, workspace });
  async function startAgentEdit({ project, instruction, model = null }) {
    const cleanPrompt = String(instruction || "").trim();
    if (!cleanPrompt) {
      throw Object.assign(new Error("Missing CAD prompt instruction"), { statusCode: 400 });
    }
    const circuitHint = project.hasCircuit
      ? [
          `- Circuit spec JSON (SINGLE SOURCE OF TRUTH): ${project.circuitPath}`,
          `Current circuit.json: ${JSON.stringify(project.circuit)}`,
        ]
      : [];

    const circuitInstructions = project.hasCircuit
      ? [
          `1. CIRCUIT-FIRST RULE: For any wiring, GPIO pin reassignment, resistor/component value, label, enable/disable, or custom jumper net change, edit '${project.circuitPath}' (or PUT http://127.0.0.1:${localPort}${basePath}/api/projects/${encodeURIComponent(project.id)}/circuit). '${project.modelPath}' automatically reads circuit.json to regenerate Layer 1 & Layer 2 carved channels, via holes, 3D GLB wires, the 2D Schematic Diagram, and the Assembly Guide in sync.`,
          `2. Only edit '${project.modelPath}' (or '${project.metaPath}') if physical enclosure geometry or new 3D pocket shapes are needed.`,
        ]
      : [
          `1. Edit '${project.modelPath}' (and update params/parameterSchema in '${project.metaPath}' if adding/changing parameters). Keep 'part' strictly printable (never include ghost preview geometry in 'part') and prefer 2D sketch fillets before extruding.`,
        ];

    const fullPrompt = [
      `You are editing a Pocket Cloud CAD Studio parametric 3D part using build123d.`,
      `Project ID: ${project.id} (${project.title})`,
      `Files on disk:`,
      `- Model script: ${project.modelPath}`,
      `- Metadata & params JSON: ${project.metaPath}`,
      ...circuitHint,
      `- Output preview sheet: ${path.join(project.latestBuildDir, "preview.png")}`,
      `Current parameters: ${JSON.stringify(project.params || {})}`,
      `Current geometry metrics: ${JSON.stringify(project.metrics || null)}`,
      ``,
      `User CAD Request:`,
      cleanPrompt,
      ``,
      `Instructions:`,
      ...circuitInstructions,
      `3. Trigger a build via: curl -sf -X POST "http://127.0.0.1:${localPort}${basePath}/api/projects/${encodeURIComponent(project.id)}/build" -H "Content-Type: application/json" -d '{"note":"AGY edit"}'`,
      `4. Visually inspect '${path.join(project.latestBuildDir, "preview.png")}' using read_file to verify geometry, cutouts, and proportions across all 4 views. If anything looks wrong, fix and rebuild once more.`,
      `5. Summarize the exact circuit / dimensional changes and build metrics (bbox, weight, watertight).`,
    ].join("\n");

    const data = await agy.startChat({
      prompt: fullPrompt,
      model: model || undefined,
      mode: "auto",
      source: "cad-studio",
    });
    return {
      ok: true,
      projectId: project.id,
      runId: data.runId,
      agySessionId: data.sessionId || null,
    };
  }

  function proxyAgyRunStream(runId, req, res) {
    return agy.proxyRunStream(runId, req, res);
  }

  return {
    startAgentEdit,
    proxyAgyRunStream,
  };
}

module.exports = {
  createAgyBridge,
};
