// SPDX-License-Identifier: MIT
// Copyright (c) 2026 wangzhuo

//! FLiTo image-to-3D tool. Drives the dedicated FLiTo engine helper over its
//! HTTP API (preprocess → generate → decode SDF mesh → download GLB), saves the
//! mesh under the support directory, and hands the path back for the reply.
//! Mirrors `images.rs`: an app-level capability every chat model gets, backed
//! by its own engine slot so the foreground chat engine is never swapped.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use futures_util::StreamExt;
use serde_json::{json, Map, Value};
use tokio_util::sync::CancellationToken;

use crate::state::AppState;

pub const TOOL_NAME: &str = "generate_3d";
pub const ENGINE_ID: &str = "nuomi";
/// Preferred model folder when the user has not chosen one; the FLiTo bundle
/// installed under MIMI models/nuomi carries this id. The 4-step generator is
/// noticeably cleaner than the 1-step prototype, so it wins when installed.
pub const DEFAULT_MODEL_ID: &str = "flito_4step_dmdinit";
/// Higher-quality bundles are tried first; 1-step remains the fallback.
const MODEL_PREFERENCE: &[&str] = &[DEFAULT_MODEL_ID, "flito_4step_mfinit", "flito_1step"];

#[derive(Debug, Clone)]
pub struct GeneratedModel3d {
    pub path: String,
    pub note: String,
}

/// The installed NUOMI runtime, or `None` when its pack is missing.
pub fn engine(state: &AppState) -> Option<String> {
    let packs = state.packs.read();
    let pack = packs.latest(ENGINE_ID)?;
    pack.descriptor()
        .capabilities
        .iter()
        .any(|capability| capability == "3d")
        .then(|| pack.id.clone())
}

/// Installed 3D model bundles under MIMI's `models/nuomi` root.
pub fn models3d_models(state: &AppState) -> Vec<crate::models::ModelRow> {
    let Some(engine) = engine(state) else {
        return Vec::new();
    };
    let layout = crate::models::pack_layout(&state.paths, &engine);
    let mut rows = crate::models::installed_models(&state.paths, &engine, layout)
        .into_iter()
        .filter(|row| row.capabilities.iter().any(|capability| capability == "3d"))
        .collect::<Vec<_>>();
    rows.sort_by(|left, right| left.id.cmp(&right.id));
    rows
}

/// The 3D model a call should use when the user did not pick one. 3D models
/// have no composer picker: prefer the cleaner 4-step bundles, then 1-step,
/// then whatever bundle was installed first.
pub fn default_model3d_model(
    models: &[crate::models::ModelRow],
) -> Option<crate::models::ModelRow> {
    MODEL_PREFERENCE
        .iter()
        .find_map(|preferred| models.iter().find(|row| row.id == *preferred).cloned())
        .or_else(|| models.first().cloned())
}

/// Function schema handed to models with `tool-use`. `None` hides the tool when
/// the NUOMI runtime or its model bundle is not installed.
pub fn tool_definition(state: &AppState) -> Option<Value> {
    engine(state)?;
    if models3d_models(state).is_empty() {
        return None;
    }
    Some(json!({
        "type": "function",
        "function": {
            "name": TOOL_NAME,
            "description": "把一张图片转换成 3D 模型（GLB 网格，可导入 Blender 等建模软件），结果会自动附在回复里。只在用户明确要求把某张图做成 3D 模型 / 生成 3D 模型时调用；纯聊天、写作、代码不要调用。输入必须是图片：用户本轮附带了图片时直接调用（默认用第一张附件）；也可以把此前 generate_images 生成并出现在对话里的图片路径传给 image。只有文字没有图片时不要调用，先请用户附一张图，或先用 generate_images 画一张图。",
            "parameters": {
                "type": "object",
                "properties": {
                    "image": {
                        "type": "string",
                        "description": "可选：输入图片的本地路径（需在支持目录内或本轮附件中）。省略时用本轮第一张附件图片。"
                    },
                    "imageIndex": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "可选：使用本轮第几张附件图片（从 0 开始），默认第一张。"
                    }
                },
                "required": []
            }
        }
    }))
}

/// System-prompt block. Native engines get the schema above, but the catalog
/// line tells models the capability exists before the user asks; engines
/// without `tool-use` also need the ```tool wire format.
pub fn guidance(native: bool) -> String {
    let mut lines = vec![
        "你拥有把图片转换成 3D 模型的能力 generate_3d（本机已安装 NUOMI 3D 引擎）。只有当用户明确要求把某张图做成 3D 模型、生成 3D 模型时调用；普通聊天、写作、代码、解释概念都不要调用。"
            .to_string(),
        "输入必须是一张图片：用户本轮附带了图片时直接调用 generate_3d（不传参数用第一张附件，可用 imageIndex 选其他张）；用户要求把此前画图生成的图片变成 3D 时，把 generate_images 结果里的图片路径传给 image。只有文字没有图片时不要凭空调用：先用 generate_images 画出图，或请用户附一张图片。"
            .to_string(),
        "生成需要约 15–30 秒（首次启动还要加载模型），结果是一份 .glb 文件并自动附在你的回复里；同一张图不要重复调用。"
            .to_string(),
    ];
    if !native {
        lines.push(
            "调用格式：```tool\n{\"name\":\"generate_3d\",\"arguments\":{}}\n```".to_string(),
        );
    }
    lines.join("\n")
}

fn pick_input(state: &AppState, args: &Value, references: &[String]) -> Result<PathBuf, String> {
    if let Some(raw) = args
        .get("image")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let candidate = Path::new(raw);
        if !candidate.is_file() {
            return Err(format!("输入图片不存在：{raw}"));
        }
        let allowed = crate::paths::contains(candidate, &state.paths.support)
            || references.iter().any(|item| item.trim() == raw);
        if !allowed {
            return Err(format!(
                "输入图片路径不在允许目录中（支持目录或本轮附件）：{raw}"
            ));
        }
        return Ok(candidate.to_path_buf());
    }
    let selected = match image_index_argument(args)? {
        Some(index) => {
            let Some(path) = references.get(index) else {
                return Err(format!(
                    "imageIndex {index} 超出本轮附件范围（共 {} 张图片）",
                    references.len()
                ));
            };
            path.clone()
        }
        None => references.first().cloned().ok_or_else(|| {
            "generate_3d 需要一张输入图片：请用户先在消息里附带图片，或先用 generate_images 画一张"
                .to_string()
        })?,
    };
    let candidate = PathBuf::from(selected);
    if !candidate.is_file() {
        return Err(format!("输入图片不存在：{}", candidate.display()));
    }
    Ok(candidate)
}

/// `imageIndex` must be an explicit, in-range 0-based index. It never falls
/// back to the first attachment: the model asked for a particular image, and
/// generating a different one silently is worse than failing.
fn image_index_argument(args: &Value) -> Result<Option<usize>, String> {
    match args.get("imageIndex") {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_u64()
            .map(|index| Some(index as usize))
            .ok_or_else(|| "imageIndex 必须是非负整数".into()),
    }
}

fn progress_phase(event: &Value) -> Option<String> {
    if event.get("type").and_then(Value::as_str) != Some("progress") {
        return None;
    }
    let step = event.get("step").and_then(Value::as_str)?;
    let label = match step {
        "preprocess" => "预处理图片",
        "sampling" => "采样 3D 形状",
        "decoding" => "解码 3D 高斯",
        "saving" | "compressing" => "保存 3D 结果",
        "cells" => "准备网格单元",
        "network" => "解码网格",
        "flexicubes" => "提取网格面",
        "gaussians" => "读取高斯颜色",
        "colours" => "写入顶点颜色",
        "glb" => "导出 GLB",
        _ => "生成 3D 模型",
    };
    let progress = event.get("progress").and_then(Value::as_u64).unwrap_or(0);
    Some(format!("3D：{label} {progress}%"))
}

/// Read an SSE stream from the FLiTo demo until its `complete` event, or return
/// the engine's `error` message. Intermediate `progress` events feed `on_event`.
async fn read_sse_until_complete(
    response: reqwest::Response,
    cancel: &CancellationToken,
    mut on_event: impl FnMut(&Value),
) -> Result<Value, String> {
    let mut stream = response.bytes_stream();
    let mut buffer: Vec<u8> = Vec::new();
    loop {
        let chunk = tokio::select! {
            _ = cancel.cancelled() => return Err("已取消".into()),
            next = stream.next() => next,
        };
        let Some(chunk) = chunk else { break };
        let chunk = chunk.map_err(|error| format!("读取 3D 引擎流失败：{error}"))?;
        buffer.extend_from_slice(&chunk);
        while let Some(index) = buffer.iter().position(|byte| *byte == b'\n') {
            let line: Vec<u8> = buffer.drain(..=index).collect();
            let line = String::from_utf8_lossy(&line);
            let line = line.trim_end_matches(['\r', '\n']);
            let Some(payload) = line.strip_prefix("data:") else {
                continue;
            };
            let payload = payload.trim();
            if payload.is_empty() || payload == "[DONE]" {
                continue;
            }
            let Ok(value) = serde_json::from_str::<Value>(payload) else {
                continue;
            };
            match value.get("type").and_then(Value::as_str) {
                Some("error") => {
                    let message = value
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("FLiTo 生成失败");
                    return Err(message.to_string());
                }
                Some("complete") => return Ok(value),
                _ => on_event(&value),
            }
        }
    }
    Err("3D 引擎流在完成前结束".into())
}

fn multipart_preprocess_body(image: &Path, bytes: &[u8], boundary: &str) -> Vec<u8> {
    let mut body = Vec::new();
    for (name, value) in [
        ("crop", "true"),
        ("remove_bg", "true"),
        ("keep_optical_axis", "true"),
        // White/background pixels at anti-aliased edges otherwise stick to the
        // baked vertex colours as a grey halo.
        ("decontaminate", "true"),
    ] {
        body.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n"
            )
            .as_bytes(),
        );
    }
    let filename = image
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("image.png")
        .replace(['"', '\r', '\n'], "_");
    let mime = match image
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        _ => "image/png",
    };
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"image\"; filename=\"{filename}\"\r\nContent-Type: {mime}\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(bytes);
    body.extend_from_slice(b"\r\n");
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    body
}

fn error_body(status: reqwest::StatusCode, text: &str) -> String {
    let clipped: String = text.chars().take(300).collect();
    format!("HTTP {}：{clipped}", status.as_u16())
}

fn json_for(model_id: &str, value: Value) -> String {
    let mut map = Map::new();
    map.insert(model_id.to_string(), value);
    Value::Object(map).to_string()
}

async fn fetch<T: serde::de::DeserializeOwned>(
    request: reqwest::RequestBuilder,
    cancel: &CancellationToken,
    what: &str,
) -> Result<T, String> {
    let response = tokio::select! {
        _ = cancel.cancelled() => return Err("已取消".into()),
        result = request.send() => result.map_err(|error| format!("{what}：{error}"))?,
    };
    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(format!("{what}失败：{}", error_body(status, &text)));
    }
    response
        .json::<T>()
        .await
        .map_err(|error| format!("{what}响应无效：{error}"))
}

#[allow(clippy::too_many_arguments)]
async fn post_sse(
    http: &reqwest::Client,
    url: &str,
    form: &[(String, String)],
    cancel: &CancellationToken,
    what: &str,
    on_event: impl FnMut(&Value),
) -> Result<Value, String> {
    let request = http.post(url).form(form).timeout(Duration::from_secs(900));
    let response = tokio::select! {
        _ = cancel.cancelled() => return Err("已取消".into()),
        result = request.send() => result.map_err(|error| format!("{what}：{error}"))?,
    };
    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(format!("{what}失败：{}", error_body(status, &text)));
    }
    read_sse_until_complete(response, cancel, on_event).await
}

pub async fn run_tool(
    state: &Arc<AppState>,
    args: &Value,
    references: &[String],
    thread_id: &str,
    turn_id: &str,
    cancel: &CancellationToken,
) -> Result<GeneratedModel3d, String> {
    let engine =
        engine(state).ok_or_else(|| "NUOMI 还没有安装运行时，无法生成 3D 模型".to_string())?;
    let models = models3d_models(state);
    if models.is_empty() {
        return Err("NUOMI 还没有已安装的 3D 模型（models/nuomi/flito_1step）".to_string());
    }
    let model = default_model3d_model(&models).unwrap_or_else(|| models[0].clone());
    let input = pick_input(state, args, references)?;
    if cancel.is_cancelled() {
        return Err("已取消".into());
    }

    // One retry after a crashed/stopped helper: a connection-level failure means
    // the long-lived 3D process disappeared between prepare and the request.
    for attempt in 0..2 {
        match run_attempt(
            state, &engine, &model.id, &input, thread_id, turn_id, cancel,
        )
        .await
        {
            Ok(result) => return Ok(result),
            Err(error) => {
                if attempt == 0 && !cancel.is_cancelled() && is_transport_failure(&error) {
                    state.log_line(
                        ENGINE_ID,
                        "warning",
                        &format!("3D 引擎请求中断，重启后重试一次：{error}"),
                    );
                    let _ = state.runtime.stop(state, ENGINE_ID).await;
                    continue;
                }
                return Err(error);
            }
        }
    }
    Err("3D 生成失败".into())
}

fn is_transport_failure(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    [
        "error sending request",
        "connection refused",
        "connection reset",
        "connection closed",
        "broken pipe",
        "unexpected eof",
        "os error 32",
        "os error 54",
        "os error 61",
        "连接",
    ]
    .iter()
    .any(|needle| lower.contains(needle) || message.contains(needle))
}

async fn run_attempt(
    state: &Arc<AppState>,
    engine: &str,
    model: &str,
    input: &Path,
    thread_id: &str,
    turn_id: &str,
    cancel: &CancellationToken,
) -> Result<GeneratedModel3d, String> {
    state.emit(
        "chat://phase",
        json!({"threadId": thread_id, "turnId": turn_id, "phase": "准备 3D 引擎"}),
    );
    let view = state.runtime.prepare_model3d(state, engine, model).await?;
    let port = view.port.ok_or_else(|| "3D 引擎没有可用端口".to_string())?;
    let base = format!("http://127.0.0.1:{port}");
    let emit_phase = |phase: &str| {
        state.emit(
            "chat://phase",
            json!({"threadId": thread_id, "turnId": turn_id, "phase": phase}),
        );
    };
    emit_phase("3D：预处理图片");

    let models: Value = fetch(
        state
            .http
            .get(format!("{base}/models"))
            .timeout(Duration::from_secs(30)),
        cancel,
        "读取 NUOMI 模型信息",
    )
    .await?;
    let slot = models
        .get("models")
        .and_then(Value::as_array)
        .and_then(|rows| rows.first())
        .ok_or_else(|| "NUOMI 引擎还没有可用模型".to_string())?;
    let model_id = slot
        .get("model_id")
        .and_then(Value::as_str)
        .ok_or_else(|| "NUOMI 模型信息缺少 model_id".to_string())?
        .to_string();
    let steps = slot
        .get("default_sampling_steps")
        .and_then(Value::as_u64)
        .unwrap_or(1);
    let cfg_scale = slot
        .get("default_cfg_scale")
        .and_then(Value::as_f64)
        .unwrap_or(1.0);
    let inference_mode = slot
        .get("default_inference_mode")
        .and_then(Value::as_str)
        .unwrap_or("meanflow")
        .to_string();
    let ode_method = slot
        .get("default_ode_sampling_method")
        .and_then(Value::as_str)
        .unwrap_or("euler")
        .to_string();

    // 1. Preprocess (multipart file upload).
    let image_bytes = crate::paths::read_capped(input, 64 * 1024 * 1024)
        .map_err(|error| format!("读取输入图片失败：{error}"))?;
    let boundary = format!("----mimi{}", uuid::Uuid::new_v4().simple());
    let body = multipart_preprocess_body(input, &image_bytes, &boundary);
    let preprocess: Value = fetch(
        state
            .http
            .post(format!("{base}/preprocess"))
            .header(
                reqwest::header::CONTENT_TYPE,
                format!("multipart/form-data; boundary={boundary}"),
            )
            .body(body)
            .timeout(Duration::from_secs(180)),
        cancel,
        "预处理输入图片",
    )
    .await?;
    let preprocess_id = preprocess
        .get("preprocess_id")
        .and_then(Value::as_str)
        .ok_or_else(|| "预处理响应缺少 preprocess_id".to_string())?
        .to_string();

    // 2. Generate 3D Gaussians from the cached conditioning image.
    emit_phase("3D：生成 3D 形状");
    let generate_form = vec![
        ("preprocess_id".to_string(), preprocess_id),
        ("model_ids".to_string(), model_id.clone()),
        (
            "sampling_steps_by_model".to_string(),
            json_for(&model_id, json!(steps)),
        ),
        (
            "cfg_scale_by_model".to_string(),
            json_for(&model_id, json!(cfg_scale)),
        ),
        (
            "inference_mode_by_model".to_string(),
            json_for(&model_id, json!(inference_mode)),
        ),
        (
            "ode_sampling_method_by_model".to_string(),
            json_for(&model_id, json!(ode_method)),
        ),
        ("compress_spz".to_string(), "false".to_string()),
    ];
    let mut last_phase = String::new();
    let generated = post_sse(
        &state.http,
        &format!("{base}/generate-stream"),
        &generate_form,
        cancel,
        "生成 3D 模型",
        |event| {
            if let Some(phase) = progress_phase(event) {
                if phase != last_phase {
                    last_phase = phase.clone();
                    emit_phase(&phase);
                }
            }
        },
    )
    .await?;
    let result_id = generated
        .get("result_id")
        .and_then(Value::as_str)
        .ok_or_else(|| "生成响应缺少 result_id".to_string())?
        .to_string();

    // 3. Decode the tokenizer's FlexiCubes SDF mesh into a GLB.
    emit_phase("3D：解码 GLB 网格");
    let decode_form = vec![
        ("result_id".to_string(), result_id),
        ("model_id".to_string(), model_id),
        ("colour".to_string(), "gaussians".to_string()),
    ];
    let decoded = post_sse(
        &state.http,
        &format!("{base}/decode-sdf-mesh-stream"),
        &decode_form,
        cancel,
        "解码 3D 网格",
        |_event| {},
    )
    .await?;

    let glb_filename = decoded
        .get("glb_filename")
        .and_then(Value::as_str)
        .map(str::to_string);
    let glb_ref = decoded
        .get("glb_url")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| glb_filename.as_ref().map(|name| format!("/assets/{name}")))
        .ok_or_else(|| "网格响应缺少 glb_url".to_string())?;
    let glb_url = if glb_ref.starts_with("http://") || glb_ref.starts_with("https://") {
        glb_ref
    } else {
        format!(
            "{base}/{}",
            glb_ref.trim_start_matches("./").trim_start_matches('/')
        )
    };

    emit_phase("3D：下载 GLB 文件");
    let response = tokio::select! {
        _ = cancel.cancelled() => return Err("已取消".into()),
        result = state.http.get(&glb_url).timeout(Duration::from_secs(300)).send() => {
            result.map_err(|error| format!("下载 GLB 失败：{error}"))?
        }
    };
    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(format!("下载 GLB 失败：{}", error_body(status, &text)));
    }
    let bytes = tokio::select! {
        _ = cancel.cancelled() => return Err("已取消".into()),
        result = response.bytes() => result.map_err(|error| format!("读取 GLB 失败：{error}"))?,
    };

    let dir = state.paths.models3d_dir();
    std::fs::create_dir_all(&dir).map_err(|error| format!("创建 3D 模型目录失败：{error}"))?;
    let safe_name = glb_filename
        .filter(|name| {
            name.ends_with(".glb")
                && !name.contains('/')
                && !name.contains('\\')
                && !name.starts_with('.')
        })
        .unwrap_or_else(|| format!("nuomi-{}.glb", uuid::Uuid::new_v4().simple()));
    let mut path = dir.join(&safe_name);
    let mut suffix = 1u32;
    while path.exists() {
        let stem = safe_name.strip_suffix(".glb").unwrap_or(&safe_name);
        path = dir.join(format!("{stem}-{suffix}.glb"));
        suffix += 1;
    }
    std::fs::write(&path, &bytes).map_err(|error| format!("保存 GLB 失败：{error}"))?;

    let size_text = decoded
        .get("glb_size")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| format!("{:.1} MB", bytes.len() as f64 / 1_048_576.0));
    let faces = decoded.pointer("/stats/num_faces").and_then(Value::as_u64);
    let note = match faces {
        Some(faces) => format!("GLB · {size_text} · {faces} 面"),
        None => format!("GLB · {size_text}"),
    };
    Ok(GeneratedModel3d {
        path: path.display().to_string(),
        note,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model_row(id: &str) -> crate::models::ModelRow {
        crate::models::ModelRow {
            id: id.to_string(),
            engine: ENGINE_ID.to_string(),
            name: id.to_string(),
            path: format!("/models/{id}"),
            bytes: 0,
            modified: 0.0,
            quantization: None,
            family: None,
            capabilities: vec!["3d".to_string()],
            shared: false,
        }
    }

    #[test]
    fn four_step_model_is_preferred_when_installed() {
        let only_one = vec![model_row("flito_1step")];
        assert_eq!(
            default_model3d_model(&only_one).map(|row| row.id),
            Some("flito_1step".to_string())
        );
        let both = vec![model_row("flito_1step"), model_row("flito_4step_dmdinit")];
        assert_eq!(
            default_model3d_model(&both).map(|row| row.id),
            Some("flito_4step_dmdinit".to_string())
        );
    }

    #[test]
    fn image_index_is_validated_instead_of_falling_back() {
        let none = serde_json::json!({});
        assert_eq!(image_index_argument(&none).unwrap(), None);
        let null = serde_json::json!({"imageIndex": null});
        assert_eq!(image_index_argument(&null).unwrap(), None);
        let second = serde_json::json!({"imageIndex": 1});
        assert_eq!(image_index_argument(&second).unwrap(), Some(1));
        let negative = serde_json::json!({"imageIndex": -1});
        assert!(image_index_argument(&negative).is_err());
        let fractional = serde_json::json!({"imageIndex": 0.5});
        assert!(image_index_argument(&fractional).is_err());
    }

    async fn sse_stub(
        body: &'static [u8],
        keep_open: bool,
    ) -> (String, tokio::task::JoinHandle<()>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            // Drain the request headers before replying. Closing a socket while
            // unread request bytes sit in the receive buffer sends a TCP RST and
            // can race with hyper reading the response body.
            let mut request = Vec::with_capacity(1024);
            let mut buffer = [0_u8; 1024];
            loop {
                let read = socket.read(&mut buffer).await.unwrap();
                if read == 0 {
                    return;
                }
                request.extend_from_slice(&buffer[..read]);
                if request.windows(4).any(|window| window == b"\r\n\r\n") {
                    break;
                }
            }
            if keep_open {
                socket
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n",
                    )
                    .await
                    .unwrap();
                socket
                    .write_all(format!("{:x}\r\n", body.len()).as_bytes())
                    .await
                    .unwrap();
                socket.write_all(body).await.unwrap();
                socket.write_all(b"\r\n").await.unwrap();
                socket.flush().await.unwrap();
                tokio::time::sleep(std::time::Duration::from_secs(5)).await;
            } else {
                socket
                    .write_all(
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        )
                        .as_bytes(),
                    )
                    .await
                    .unwrap();
                socket.write_all(body).await.unwrap();
                socket.flush().await.unwrap();
                let _ = socket.shutdown().await;
            }
        });
        (format!("http://{address}/"), handle)
    }

    #[tokio::test]
    async fn sse_reader_returns_complete_and_reports_error_events() {
        let (url, server) = sse_stub(
            b"data: {\"type\":\"progress\",\"step\":\"glb\",\"progress\":50}\n\ndata: {\"type\":\"complete\",\"result_id\":\"r1\"}\n\n",
            false,
        )
        .await;
        let response = reqwest::get(&url).await.unwrap();
        let mut progress = Vec::new();
        let value = read_sse_until_complete(response, &CancellationToken::new(), |event| {
            progress.push(event.clone())
        })
        .await
        .unwrap();
        assert_eq!(value["result_id"], "r1");
        assert_eq!(progress.len(), 1);
        server.await.unwrap();

        let (url, server) = sse_stub(
            b"data: {\"type\":\"error\",\"message\":\"boom\"}\n\n",
            false,
        )
        .await;
        let response = reqwest::get(&url).await.unwrap();
        let error = read_sse_until_complete(response, &CancellationToken::new(), |_| {})
            .await
            .unwrap_err();
        assert_eq!(error, "boom");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn sse_reader_cancels_while_waiting_for_events() {
        let (url, server) = sse_stub(
            b"data: {\"type\":\"progress\",\"step\":\"glb\",\"progress\":10}\n\n",
            true,
        )
        .await;
        let response = reqwest::get(&url).await.unwrap();
        let cancel = CancellationToken::new();
        let trigger = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            trigger.cancel();
        });
        let error = read_sse_until_complete(response, &cancel, |_| {})
            .await
            .unwrap_err();
        assert_eq!(error, "已取消");
        server.abort();
    }

    #[test]
    fn connection_failures_are_retried_but_http_errors_are_not() {
        assert!(is_transport_failure(
            "生成 3D 模型：error sending request for url (http://127.0.0.1:8500/generate-stream)"
        ));
        assert!(is_transport_failure("下载 GLB 失败：connection refused"));
        assert!(!is_transport_failure("预处理输入图片：HTTP 500"));
        assert!(!is_transport_failure("已取消"));
    }
}
