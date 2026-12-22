//! Lookups over a review's skeleton and reviewed marks. The view asks for a hunk's path and
//! whether files and sections are reviewed for every row it draws; walking the skeleton and the
//! marks each time is quadratic, which a branch of thousands of hunks cannot afford per frame.

use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use super::Review;
use crate::protocol::ReviewGetResult;

/// What an index was made from: the lists' addresses and lengths, with the version and the
/// state's time so a list that reuses an address is not taken for the old one.
#[derive(Clone, Debug, PartialEq)]
struct Source {
    files: (usize, usize),
    groups: (usize, usize),
    mechanical: (usize, usize),
    marks: (usize, usize),
    head: String,
    created_at: String,
    updated_at: String,
}

fn list<T>(v: &[T]) -> (usize, usize) {
    (v.as_ptr() as usize, v.len())
}

impl Source {
    fn of(g: &ReviewGetResult) -> Source {
        Source {
            files: list(&g.skeleton.files),
            groups: list(&g.guide.groups),
            mechanical: list(&g.guide.mechanical),
            marks: list(&g.state.reviewed_hunks),
            head: g.head.clone(),
            created_at: g.guide.created_at.clone(),
            updated_at: g.state.updated_at.clone(),
        }
    }

    fn is_of(&self, g: &ReviewGetResult) -> bool {
        self.files == list(&g.skeleton.files)
            && self.groups == list(&g.guide.groups)
            && self.mechanical == list(&g.guide.mechanical)
            && self.marks == list(&g.state.reviewed_hunks)
            && self.head == g.head
            && self.created_at == g.guide.created_at
            && self.updated_at == g.state.updated_at
    }
}

#[derive(Debug)]
pub struct Index {
    source: Source,
    /// Where a hunk is in the skeleton: its file entry and its place in it.
    at: HashMap<String, (usize, usize)>,
    /// Every path in the diff, in order, once each.
    pub files: Vec<String>,
    by_path: HashMap<String, Vec<String>>,
    /// Paths whose hunks are all marked reviewed.
    reviewed: HashSet<String>,
    /// Groups and mechanical sections whose files are all reviewed.
    done: HashSet<String>,
}

impl Index {
    fn of(g: &ReviewGetResult) -> Index {
        let mut at = HashMap::new();
        let mut files = Vec::new();
        let mut by_path: HashMap<String, Vec<String>> = HashMap::new();
        for (i, f) in g.skeleton.files.iter().enumerate() {
            for (j, h) in f.hunks.iter().enumerate() {
                at.entry(h.id.clone()).or_insert((i, j));
                if !by_path.contains_key(&h.path) {
                    files.push(h.path.clone());
                }
                by_path.entry(h.path.clone()).or_default().push(h.id.clone());
            }
        }
        let marks: HashSet<&str> = g.state.reviewed_hunks.iter().map(String::as_str).collect();
        let reviewed: HashSet<String> =
            by_path.iter().filter(|(_, ids)| ids.iter().all(|h| marks.contains(h.as_str()))).map(|(p, _)| p.clone()).collect();
        // A section's hunks the skeleton does not know have no file, so they do not count.
        let path = |id: &str| at.get(id).map(|&(i, j): &(usize, usize)| g.skeleton.files[i].hunks[j].path.as_str());
        let all_done = |ids: &mut dyn Iterator<Item = &str>| {
            let mut paths = ids.filter_map(path).peekable();
            paths.peek().is_some() && paths.all(|p| reviewed.contains(p))
        };
        let groups = g.guide.groups.iter().filter(|x| all_done(&mut x.hunks.iter().map(|h| h.id.as_str()))).map(|x| x.id.clone());
        let mechanical = g.guide.mechanical.iter().filter(|m| all_done(&mut m.hunks.iter().map(String::as_str))).map(|m| m.id.clone());
        let done = groups.chain(mechanical).collect();
        Index { source: Source::of(g), at, files, by_path, reviewed, done }
    }

    pub fn place(&self, hunk: &str) -> Option<(usize, usize)> {
        self.at.get(hunk).copied()
    }

    pub fn file_hunks(&self, path: &str) -> &[String] {
        self.by_path.get(path).map_or(&[], Vec::as_slice)
    }

    pub fn file_reviewed(&self, path: &str) -> bool {
        self.reviewed.contains(path)
    }

    pub fn reviewed_count(&self) -> usize {
        self.reviewed.len()
    }

    pub fn section_done(&self, id: &str) -> bool {
        self.done.contains(id)
    }
}

impl Review {
    /// The index of what is on screen, made again when the skeleton, guide or marks changed.
    pub(super) fn index(&self) -> Option<Rc<Index>> {
        let g = self.got.as_ref()?;
        let mut kept = self.index.borrow_mut();
        if let Some(x) = kept.as_ref().filter(|x| x.source.is_of(g)) {
            return Some(x.clone());
        }
        let x = Rc::new(Index::of(g));
        *kept = Some(x.clone());
        Some(x)
    }
}
