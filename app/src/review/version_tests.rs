//! The footer after "changes requested on v1, its needs-you item closed, v2 published": an older
//! version is read-only (a notice and "Go to latest"), and on the latest the verdict and drafts
//! never name the closed item, so they go to the crew thread.
use super::*;
use rune::{Env, Runtime};

fn settle(rt: &mut Runtime<App>) {
    for i in 0..4 {
        rt.frame(if i == 0 { 1.0 / 60.0 } else { 0.5 });
    }
}

/// The review at `head` ("b" is v1, "c" is v2): changes were requested on v1, and a draft written
/// on v1 is still unsent.
fn version(head: &str) -> Value {
    let mut v = json!({
        "agentId": "b", "threadId": "b-3", "baseRef": "main", "branch": "helm/b-3", "base": "a", "head": head, "link": "helm://review/b-3",
        "guide": { "version": 1, "threadId": "b-3", "base": "a", "head": head, "source": "author", "title": "T", "overview": "O",
            "revision": if head == "b" { 1 } else { 2 },
            "groups": [{ "id": "g1", "title": "Core", "summary": "s", "attention": "skim", "risk": "low", "why": "w", "hunks": [{ "id": "a.ts#1" }] }],
            "mechanical": [], "createdAt": "", "author": { "threadId": "b-3" } },
        "skeleton": { "version": 1, "baseRef": "main", "branch": "helm/b-3", "base": "a", "head": head, "commits": 2, "files": [],
            "totals": { "files": 0, "hunks": 0, "added": 0, "removed": 0 } },
        "state": { "version": 1, "threadId": "b-3", "head": head, "reviewedGroups": [], "reviewedHunks": [], "updatedAt": "",
            "verdict": { "kind": "changes_requested", "at": "2025-12-09T10:00:00Z", "overrode": false, "guideHead": "b" },
            "comments": [{ "id": "stuck", "anchor": { "groupId": "g1" }, "text": "Still wrong", "createdAt": "", "guideHead": "b" }] },
        "versions": [{ "revision": 1, "head": "b", "title": "T", "createdAt": "" }, { "revision": 2, "head": "c", "title": "T", "createdAt": "" }]
    });
    if head == "b" {
        v["stale"] = json!({ "guideHead": "b", "head": "c" });
    }
    v
}

/// Opened from the needs-you item the v1 verdict answered (now closed), at `head`.
fn opened(head: &str) -> Runtime<App> {
    let mut s = App::default();
    s.open_review("b-3", Some("0c731778".into()));
    let (_, _, done) = s.calls.borrow_mut().remove(0);
    done(&mut s, &mut Tx::default(), Ok(version(head)));
    s.review.as_mut().unwrap().head = Some(head.into());
    s.calls.borrow_mut().clear();
    let mut rt = Runtime::new(s, crate::view::view, (1100.0, 700.0), Env::new(true, 1.0));
    settle(&mut rt);
    rt
}

#[test]
fn an_older_version_offers_go_to_latest_and_no_review_actions() {
    let mut rt = opened("b");
    assert!(rt.find("review-older-notice").is_some());
    assert!(rt.find("review-go-latest").is_some());
    for key in ["review-send", "review-approve", "review-request-changes", "review-comment-group"] {
        assert!(rt.find(key).is_none(), "{key} is not offered on v1");
    }
    rt.update(|s, _| {
        assert_eq!(s.review.as_ref().unwrap().older(), Some((1, 2)));
        // Nothing reaches helmd from v1: no verdict, no new comment.
        s.review_request_changes();
        s.review_compose(ReviewAnchor { group_id: Some("g1".into()), ..Default::default() });
        assert!(s.calls.borrow().is_empty());
        assert!(s.review.as_ref().unwrap().composer.is_none());
        // Go to latest asks for the newest version.
        s.review_go_latest();
        let calls = s.calls.borrow();
        assert_eq!(calls[0].0, "review.get");
        assert!(calls[0].1.get("head").is_none());
    });
}

#[test]
fn on_the_latest_version_the_stuck_draft_and_verdicts_go_to_the_thread() {
    let mut rt = opened("c");
    assert!(rt.find("review-older-notice").is_none());
    for key in ["review-send", "review-approve", "review-request-changes"] {
        assert!(rt.find(key).is_some(), "{key} is offered on v2");
    }
    rt.update(|s, _| {
        assert_eq!(s.review.as_ref().unwrap().older(), None);
        // The v1 draft: Send delivers it through the review send (to the crew thread).
        s.review_send_comments();
        let (m, p, _) = s.calls.borrow_mut().remove(0);
        assert_eq!(m, "artifact.sendComments");
        assert_eq!(p, json!({ "agentId": "b", "id": "b-3", "review": true }));
        s.review.as_mut().unwrap().busy = false;
        // A verdict never names the closed item.
        s.review_request_changes();
        let (m, p, _) = s.calls.borrow_mut().remove(0);
        assert_eq!(m, "review.setState");
        assert!(p.get("itemId").is_none(), "the closed item is not answered: {p}");
        assert_eq!(p["head"], "c");
    });
}

#[test]
fn the_verdict_outcome_says_where_it_went() {
    let res = ReviewSetStateResult { notified: Some(crate::protocol::ReviewNotified { thread_id: "b-3".into() }), ..Default::default() };
    assert!(verdict_text("approved", &res).contains("thread has it"));
    let res = ReviewSetStateResult { sent: Some(crate::protocol::ReviewSent { count: 1, message_id: "m".into() }), ..Default::default() };
    assert_eq!(verdict_text("changes_requested", &res), "Changes requested. 1 comment sent to the thread.");
}

#[test]
fn the_general_comment_is_hidden_on_an_older_version() {
    let mut rt = opened("b");
    assert!(rt.find(SUMMARY_KEY).is_none());
    rt.update(|s, _| {
        let r = s.review.as_mut().unwrap();
        r.summary = TextEdit::new("late");
        r.summary_dirty = true;
        s.review_save_summary();
        s.review_send_comments();
        assert!(s.calls.borrow().is_empty(), "nothing is saved or sent from v1");
    });
}

#[test]
fn the_general_comment_is_a_draft_sent_alone_or_with_a_verdict() {
    let mut rt = opened("c");
    assert!(rt.find(SUMMARY_KEY).is_some());
    rt.update(|s, _| {
        // A saved draft comes back from helmd into the field.
        let mut v = version("c");
        v["state"]["summary"] = json!("Saved overall");
        v["state"]["comments"] = json!([]);
        s.review_show(serde_json::from_value(v).unwrap(), Some("c".into()));
        let r = s.review.as_mut().unwrap();
        assert_eq!(r.summary.text, "Saved overall");
        assert_eq!(r.send_count(), 1);
        // Edited: Send saves it first, then sends ("Send comment", no line drafts).
        r.summary = TextEdit::new("Overall: fine");
        r.summary_dirty = true;
        s.review_send_comments();
        let (m, p, done) = s.calls.borrow_mut().remove(0);
        assert_eq!(m, "review.setState");
        assert_eq!(p["summary"], json!("Overall: fine"));
        let mut st = version("c")["state"].clone();
        st["summary"] = json!("Overall: fine");
        st["comments"] = json!([]);
        done(s, &mut Tx::default(), Ok(json!({ "state": st })));
        let (m, _, done) = s.calls.borrow_mut().remove(0);
        assert_eq!(m, "artifact.sendComments");
        done(s, &mut Tx::default(), Ok(json!({ "sent": [], "reviewSent": [] })));
        let r = s.review.as_mut().unwrap();
        assert!(r.summary.text.is_empty());
        assert_eq!(r.outcome.as_ref().unwrap().text, "Sent 1 comment to the thread.");
        // With a verdict: it rides along as the summary.
        for verdict in ["approved", "changes_requested"] {
            let r = s.review.as_mut().unwrap();
            r.busy = false;
            r.summary = TextEdit::new("Summary body");
            r.summary_dirty = true;
            if verdict == "approved" {
                s.review_verdict("approved", true);
            } else {
                s.review_request_changes();
            }
            let (m, p, _) = s.calls.borrow_mut().remove(0);
            assert_eq!(m, "review.setState");
            assert_eq!(p["verdict"], json!(verdict));
            assert_eq!(p["summary"], json!("Summary body"));
        }
    });
}

#[test]
fn a_sent_conversation_folds_to_one_line_and_helmd_keeps_it() {
    let mut rt = opened("c");
    rt.update(|s, _| {
        let r = s.review.as_mut().unwrap();
        let g = r.got.as_mut().unwrap();
        g.state.comments.push(ReviewComment {
            id: "q".into(),
            anchor: ReviewAnchor { group_id: Some("g1".into()), ..Default::default() },
            text: "Why?\nMore detail".into(),
            sent_at: Some("2025-12-09T10:00:00Z".into()),
            asked: true,
            replies: vec![ReviewCommentReply { author: Some("b-3".into()), text: "Because.".into(), ..Default::default() }],
            collapsed: true,
            ..Default::default()
        });
        s.review_go(Step::Group("g1".into()));
    });
    settle(&mut rt);
    assert!(rt.find("review-comment-q-count").is_some(), "folded: one line with the reply count");
    assert!(rt.find("review-collapse-q").is_none());
    rt.update(|s, _| {
        s.calls.borrow_mut().clear();
        s.review_collapse_comment("q", false);
        let calls = s.calls.borrow();
        assert_eq!(calls[0].0, "review.setState");
        assert_eq!(calls[0].1["collapse"], json!({ "commentId": "q", "collapsed": false }));
    });
    settle(&mut rt);
    assert!(rt.find("review-collapse-q").is_some(), "unfolded: the Collapse control in its header");
    assert!(rt.find("review-comment-q-count").is_none());
}
