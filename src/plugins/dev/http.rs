//! An explicit allowlist of preview routes. Never mount the desktop router.

use std::sync::Arc;
use std::sync::atomic::Ordering;

use axum::extract::{Path, Query, Request, State, WebSocketUpgrade};
use axum::http::{HeaderMap, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};

use super::Session;
use crate::{pairing, server};

pub(super) fn router(session: Arc<Session>) -> Router {
    Router::new()
        .route("/api/dev", get(status).post(control))
        .route("/api/provider/{name}", post(provider))
        .route_layer(middleware::from_fn_with_state(session.clone(), authorize))
        .route(
            "/",
            get(|| async { Html(include_str!("../../../client/dist-plugin-dev/index.html")) }),
        )
        .route("/p/_sdk.js", get(server::page_sdk))
        .route("/p/{name}/", get(page_index))
        .route("/p/{name}/{*path}", get(page_file))
        .route("/api/frame/{name}/ws", get(socket))
        .route("/api/frame/{name}/file/{id}", get(download))
        .layer(middleware::from_fn_with_state(session.clone(), local))
        .with_state(session)
}

async fn local(State(session): State<Arc<Session>>, req: Request, next: Next) -> Response {
    let headers = req.headers();
    let index = req.uri().path() == "/";
    if headers
        .get(header::HOST)
        .is_none_or(|v| v != session.host.as_str())
        || headers.get(header::ORIGIN).is_some_and(|v| {
            v.to_str().ok().and_then(|s| s.strip_prefix("http://")) != Some(&session.host)
        })
        || !index
            && headers
                .get("sec-fetch-site")
                .is_some_and(|v| v != "same-origin" && v != "none")
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mut response = next.run(req).await;
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    headers.insert(header::REFERRER_POLICY, "no-referrer".parse().unwrap());
    headers.insert(
        "cross-origin-resource-policy",
        "same-origin".parse().unwrap(),
    );
    if index {
        headers.insert(
            header::CONTENT_SECURITY_POLICY,
            "frame-ancestors 'none'".parse().unwrap(),
        );
    }
    response
}

async fn authorize(State(session): State<Arc<Session>>, req: Request, next: Next) -> Response {
    if !server::bearer_token(req.headers()).is_some_and(|t| pairing::same(t, &session.token)) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    next.run(req).await
}

async fn status(State(session): State<Arc<Session>>) -> Json<Value> {
    Json(session.current.lock().unwrap().snapshot(&session))
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum Control {
    Restart {
        revision: u64,
    },
    ViewOnly {
        revision: u64,
        #[serde(rename = "viewOnly")]
        view_only: bool,
    },
}

async fn control(State(session): State<Arc<Session>>, Json(command): Json<Control>) -> Response {
    let mut run = session.current.lock().unwrap();
    let (revision, mode) = match command {
        Control::Restart { revision } => (revision, run.view_only),
        Control::ViewOnly {
            revision,
            view_only,
        } => (revision, view_only),
    };
    if revision != run.revision {
        return (
            StatusCode::CONFLICT,
            Json(json!({"error":"The preview changed. Try again."})),
        )
            .into_response();
    }
    if session.locked && !mode {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({"error":"This session is locked to view-only."})),
        )
            .into_response();
    }
    match session.replace(&mut run, mode) {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({"error":e.to_string()})),
        )
            .into_response(),
    }
}

async fn provider(
    State(session): State<Arc<Session>>,
    Path(name): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let error =
        |code: StatusCode, why: &str| (code, Json(json!({"t":"error", "why":why}))).into_response();
    let revision = headers
        .get("x-peek-revision")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse().ok());
    let link = {
        let run = session.current.lock().unwrap();
        if revision != Some(run.revision) {
            return error(StatusCode::CONFLICT, "The preview changed. Try again.");
        }
        match body["t"].as_str() {
            Some("view") if matches!(body["place"].as_str(), Some("card" | "toolbar")) => {}
            Some("do") if run.view_only => {
                return error(StatusCode::FORBIDDEN, "This preview is view-only.");
            }
            Some("do") => {}
            _ => return error(StatusCode::BAD_REQUEST, "Expected a view or action."),
        }
        run.named(&name)
    };
    let Some(link) = link else {
        return error(StatusCode::NOT_FOUND, "Provider unavailable.");
    };
    let id = session.next_id.fetch_add(1, Ordering::Relaxed);
    match link.ask(id, &body.to_string()).await {
        Some(text) => ([(header::CONTENT_TYPE, "application/json")], text).into_response(),
        None => error(
            StatusCode::SERVICE_UNAVAILABLE,
            "The provider did not reply.",
        ),
    }
}

async fn page_index(state: State<Arc<Session>>, Path(name): Path<String>) -> Response {
    page_file(state, Path((name, String::new()))).await
}

async fn page_file(
    State(session): State<Arc<Session>>,
    Path((name, path)): Path<(String, String)>,
) -> Response {
    let link = session.current.lock().unwrap().named(&name);
    let page = link.and_then(|link| super::super::provider_page(&name, link.about().as_ref()));
    server::serve_page(page, path, &[]).await
}

async fn download(
    State(session): State<Arc<Session>>,
    Path((name, id)): Path<(String, String)>,
) -> Response {
    let link = session.current.lock().unwrap().named(&name);
    server::send_offer(link, name, id).await
}

#[derive(Deserialize)]
struct Ticket {
    ticket: String,
}

async fn socket(
    State(session): State<Arc<Session>>,
    Path(name): Path<String>,
    Query(query): Query<Ticket>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    let run = session.current.lock().unwrap();
    let Some(link) = run.named(&name) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    // The opaque ticket belongs to just this supervised link. Reloads and
    // view-only changes replace the link and close all old channels.
    if !headers.contains_key(header::ORIGIN)
        || !pairing::same(&query.ticket, &link.installation)
        || run.page_dir().is_none()
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let view_only = run.view_only;
    let id = session.next_id.fetch_add(1, Ordering::Relaxed);
    upgrade.on_upgrade(move |mut socket| async move {
        server::frame_client(&mut socket, view_only, &link, id).await;
        drop(socket);
        link.close(id);
    })
}
