//! Keeps what a file has besides its content true across a save. Most of it is carried over to
//! the new file that replaces the old one.
//!
//! All of it is best effort. Some volumes and network shares support only part of it, and a
//! tag that cannot be copied is no reason to refuse to save the text.
//!
//! Only macOS is covered so far. On other platforms these functions do nothing.

#[cfg(target_os = "macos")]
pub(crate) use macos::{
    clear_access_list, copy_access_list, copy_attributes, drop_outdated_attributes,
};
#[cfg(not(target_os = "macos"))]
pub(crate) use unsupported::{
    clear_access_list, copy_access_list, copy_attributes, drop_outdated_attributes,
};

#[cfg(target_os = "macos")]
mod macos {
    use std::{
        ffi::{c_char, c_int, c_uint, c_void, CString, OsStr},
        fs::{File, FileTimes, Metadata},
        io,
        os::{
            fd::AsRawFd,
            macos::fs::{FileTimesExt, MetadataExt as _},
            unix::{ffi::OsStrExt, fs::MetadataExt as _},
        },
        ptr::NonNull,
    };
    use xattr::FileExt;

    /// The flags a user can set that say something about the file. The others either keep it
    /// from being replaced at all, as Finder's "Locked" does, or belong to the system.
    const COPIED_FLAGS: c_uint = libc::UF_HIDDEN | libc::UF_NODUMP;

    /// `XATTR_OPERATION_INTENT_SAVE` in `xattr_flags.h`.
    const INTENT_SAVE: c_uint = 2;

    extern "C" {
        fn xattr_preserve_for_intent(name: *const c_char, intent: c_uint) -> c_int;
        fn acl_get_fd(fd: c_int) -> *mut c_void;
        fn acl_set_fd(fd: c_int, acl: *mut c_void) -> c_int;
        fn acl_init(count: c_int) -> *mut c_void;
        fn acl_free(object: *mut c_void) -> c_int;
    }

    /// Copies the extended attributes, among them Finder tags, the group, the creation date
    /// and the file flags. The access list is separate, see `copy_access_list`.
    pub(crate) fn copy_attributes(from: &File, metadata: &Metadata, to: &File) {
        for name in from.list_xattr().into_iter().flatten() {
            if let Ok(Some(value)) = from.get_xattr(&name) {
                if outlives_edit(&name, &value) {
                    let _ = to.set_xattr(&name, &value);
                }
            }
        }
        let _ = std::os::unix::fs::fchown(to, None, Some(metadata.gid()));
        if let Ok(created) = metadata.created() {
            let _ = to.set_times(FileTimes::new().set_created(created));
        }
        let flags = metadata.st_flags() & COPIED_FLAGS;
        if flags != 0 {
            // SAFETY: fchflags only uses the descriptor, which `to` keeps open.
            unsafe { libc::fchflags(to.as_raw_fd(), flags) };
        }
    }

    /// Removes from a file overwritten in place the extended attributes that `copy_attributes`
    /// would not have given a new file.
    pub(crate) fn drop_outdated_attributes(file: &File) {
        for name in file.list_xattr().into_iter().flatten() {
            if let Ok(Some(value)) = file.get_xattr(&name) {
                if !outlives_edit(&name, &value) {
                    let _ = file.remove_xattr(&name);
                }
            }
        }
    }

    /// Whether an extended attribute still holds once the file's text has changed.
    ///
    /// macOS decides that by name, and drops checksums and the like. It would also drop the
    /// attributes named here, because in general a save may turn a file into another kind of
    /// file. A save here always leaves a Markdown file in UTF-8.
    fn outlives_edit(name: &OsStr, value: &[u8]) -> bool {
        match name.as_bytes() {
            // The first holds the color label.
            b"com.apple.FinderInfo" | b"com.apple.ResourceFork" | b"com.apple.quarantine" => true,
            b"com.apple.TextEncoding" => value.to_ascii_lowercase().starts_with(b"utf-8"),
            name => CString::new(name).is_ok_and(|name| {
                // SAFETY: the name is a valid C string, and the function does not keep it.
                unsafe { xattr_preserve_for_intent(name.as_ptr(), INTENT_SAVE) != 0 }
            }),
        }
    }

    /// An access control list allocated by the system.
    struct AccessList(NonNull<c_void>);

    impl AccessList {
        /// The list on `file`, which is empty if it has none.
        fn of(file: &File) -> io::Result<Self> {
            // SAFETY: acl_get_fd only uses the descriptor, which `file` keeps open.
            match NonNull::new(unsafe { acl_get_fd(file.as_raw_fd()) }) {
                Some(list) => Ok(Self(list)),
                None => match io::Error::last_os_error() {
                    error if error.kind() == io::ErrorKind::NotFound => Self::empty(),
                    error => Err(error),
                },
            }
        }

        fn empty() -> io::Result<Self> {
            // SAFETY: acl_init has no preconditions.
            NonNull::new(unsafe { acl_init(0) })
                .map(Self)
                .ok_or_else(io::Error::last_os_error)
        }

        fn apply(&self, file: &File) {
            // SAFETY: the list is valid until dropped, and `file` keeps the descriptor open.
            unsafe { acl_set_fd(file.as_raw_fd(), self.0.as_ptr()) };
        }
    }

    impl Drop for AccessList {
        fn drop(&mut self) {
            // SAFETY: the list came from acl_get_fd or acl_init and is freed only here.
            unsafe { acl_free(self.0.as_ptr()) };
        }
    }

    /// Gives `to` exactly the access list of `from`, without what it inherited from its folder.
    pub(crate) fn copy_access_list(from: &File, to: &File) {
        if let Ok(list) = AccessList::of(from) {
            list.apply(to);
        }
    }

    pub(crate) fn clear_access_list(file: &File) {
        if let Ok(list) = AccessList::empty() {
            list.apply(file);
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod unsupported {
    use std::fs::{File, Metadata};

    pub(crate) fn copy_attributes(_from: &File, _metadata: &Metadata, _to: &File) {}

    pub(crate) fn drop_outdated_attributes(_file: &File) {}

    pub(crate) fn copy_access_list(_from: &File, _to: &File) {}

    pub(crate) fn clear_access_list(_file: &File) {}
}
