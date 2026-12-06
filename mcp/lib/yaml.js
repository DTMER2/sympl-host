import yaml from "js-yaml";

export function validateYaml(content) {
  if (typeof content !== "string") {
    return {
      ok: false,
      errors: [{ line: 1, column: 1, message: "本文が文字列ではありません" }],
    };
  }
  try {
    // 1タブに複数の YAML 文書を --- で並べられるようにする
    yaml.loadAll(content, undefined, { filename: "note.yaml" });
    return { ok: true, errors: [] };
  } catch (error) {
    const mark = error?.mark;
    return {
      ok: false,
      errors: [
        {
          line: Number.isFinite(mark?.line) ? mark.line + 1 : 1,
          column: Number.isFinite(mark?.column) ? mark.column + 1 : 1,
          message: error?.reason || error?.message || String(error),
        },
      ],
    };
  }
}
