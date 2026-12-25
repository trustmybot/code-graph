//! Whether the machine has room to run the language tools of two builds at once: the rule that lets
//! `code-graph diff` prepare both its sides together (docs/CODE_GRAPH.md, "Consumers").
use std::num::NonZero;

/// The memory a side's tools are taken to need whatever the size of its code: the runtime, the
/// language's own library and code-graph's rows.
pub const MEMORY_BASE: u64 = 256 << 20;

/// The memory a side's tools are taken to need for each byte of code the largest of them reads. Each
/// repo measured stayed below it with the base (docs/CODE_GRAPH.md gives them).
pub const MEMORY_PER_BYTE: u64 = 640;

/// The fewest cores two builds run at once on: a compiler uses more than one, its runtime's memory
/// management included.
pub const CORES_MIN: usize = 4;

/// The memory a side is taken to need when the tool with the most to read reads `bytes` of code.
fn memory_needed(bytes: u64) -> u64 {
    MEMORY_BASE.saturating_add(bytes.saturating_mul(MEMORY_PER_BYTE))
}

/// The rule: two sides, whose tools read `bytes` of code each at most, run at once when the memory
/// `available` holds both and there are `CORES_MIN` cores. Memory that is not known holds nothing.
pub fn holds_both(bytes: [u64; 2], available: Option<u64>, cores: usize) -> bool {
    let needed = memory_needed(bytes[0]).saturating_add(memory_needed(bytes[1]));
    cores >= CORES_MIN && available.is_some_and(|available| available >= needed)
}

/// Whether this machine, as it is now, runs both sides at once by `holds_both`.
pub fn room_for_both(bytes: [u64; 2]) -> bool {
    let cores = std::thread::available_parallelism().map_or(1, NonZero::get);
    holds_both(bytes, available_memory(), cores)
}

/// The memory the rule counts as available, in bytes: the free and the inactive pages. An inactive
/// page may hold a program's data, which the system compresses or swaps out when others need the
/// memory.
#[cfg(target_os = "macos")]
#[allow(deprecated)] // libc names another crate for the same system calls.
fn available_memory() -> Option<u64> {
    // SAFETY: the statistics are plain numbers, for which all zeros is a value; the call is given
    // their size and writes no more than that.
    let (result, pages) = unsafe {
        let mut pages: libc::vm_statistics64 = std::mem::zeroed();
        let mut count = libc::HOST_VM_INFO64_COUNT;
        let result = libc::host_statistics64(
            libc::mach_host_self(),
            libc::HOST_VM_INFO64,
            (&raw mut pages).cast(),
            &mut count,
        );
        (result, pages)
    };
    // SAFETY: sysconf takes a number and changes nothing.
    let page = u64::try_from(unsafe { libc::sysconf(libc::_SC_PAGESIZE) }).ok()?;
    let free = u64::from(pages.free_count) + u64::from(pages.inactive_count);
    (result == libc::KERN_SUCCESS).then_some(free * page)
}

/// The memory the rule counts as available, in bytes: the kernel's estimate of what new programs can
/// take without swapping, or what is left of the control group's limit, as in a container, when that is less.
#[cfg(target_os = "linux")]
fn available_memory() -> Option<u64> {
    let read = |path: &str| std::fs::read_to_string(path).ok();
    let machine = available_in(&read("/proc/meminfo")?)?;
    let groups = read("/proc/self/cgroup").unwrap_or_default();
    Some(left_of_groups(&groups, &read).map_or(machine, |left| left.min(machine)))
}

/// `MemAvailable` of /proc/meminfo, in bytes.
#[cfg(any(target_os = "linux", test))]
fn available_in(meminfo: &str) -> Option<u64> {
    let line = meminfo
        .lines()
        .find_map(|line| line.strip_prefix("MemAvailable:"))?;
    let kilobytes: u64 = line.trim().strip_suffix("kB")?.trim().parse().ok()?;
    Some(kilobytes << 10)
}

/// The least memory left below the limits of the process's control group and of those above it,
/// `groups` being /proc/self/cgroup; none when none has a limit. A container may see its own group
/// as the top, or name one that is not there, so the top is always asked.
#[cfg(any(target_os = "linux", test))]
fn left_of_groups(groups: &str, read: &dyn Fn(&str) -> Option<String>) -> Option<u64> {
    let mut least = None;
    for line in groups.lines() {
        let mut parts = line.splitn(3, ':').skip(1);
        let (Some(kind), Some(path)) = (parts.next(), parts.next()) else {
            continue;
        };
        let (top, limit, used) = if kind.is_empty() {
            ("/sys/fs/cgroup", "memory.max", "memory.current")
        } else if kind.split(',').any(|name| name == "memory") {
            let files = ("memory.limit_in_bytes", "memory.usage_in_bytes");
            ("/sys/fs/cgroup/memory", files.0, files.1)
        } else {
            continue;
        };
        let mut group = path.trim_end_matches('/');
        loop {
            let number = |file: &str| -> Option<u64> {
                read(&format!("{top}{group}/{file}"))?.trim().parse().ok()
            };
            if let (Some(limit), Some(used)) = (number(limit), number(used)) {
                let left = limit.saturating_sub(used);
                least = Some(least.map_or(left, |least: u64| least.min(left)));
            }
            let Some(above) = group.rfind('/') else {
                break;
            };
            group = &group[..above];
        }
    }
    least
}

/// The memory the rule counts as available, in bytes: the available physical memory, as Windows
/// gives it.
#[cfg(windows)]
fn available_memory() -> Option<u64> {
    /// MEMORYSTATUSEX of the Windows API.
    #[repr(C)]
    #[derive(Default)]
    #[allow(dead_code)] // Only the memory available is read.
    struct MemoryStatus {
        length: u32,
        load: u32,
        total: u64,
        available: u64,
        total_page_file: u64,
        available_page_file: u64,
        total_virtual: u64,
        available_virtual: u64,
        available_extended_virtual: u64,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GlobalMemoryStatusEx(status: *mut MemoryStatus) -> i32;
    }
    let mut status = MemoryStatus {
        length: size_of::<MemoryStatus>() as u32,
        ..MemoryStatus::default()
    };
    // SAFETY: the struct is laid out as the API says and holds its own size, which the call asks for.
    let found = unsafe { GlobalMemoryStatusEx(&mut status) };
    (found != 0).then_some(status.available)
}

/// Not known elsewhere, so the sides take turns.
#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
fn available_memory() -> Option<u64> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn two_sides_run_at_once_only_with_the_memory_of_both_and_four_cores() {
        let bytes = [3_000_000, 1_000_000];
        let both = 2 * (256 << 20) + 4_000_000 * 640;
        assert!(holds_both(bytes, Some(both), 4));
        assert!(!holds_both(bytes, Some(both - 1), 4), "a byte short");
        assert!(!holds_both(bytes, Some(both), 3), "a core short");
        assert!(!holds_both([0, 0], None, 64), "memory not known");
        assert!(!holds_both([u64::MAX, u64::MAX], Some(u64::MAX - 1), 64));
    }

    #[cfg(any(target_os = "macos", target_os = "linux", windows))]
    #[test]
    fn this_system_says_how_much_memory_is_available() {
        let available = available_memory().expect("the system says");
        assert!((1 << 20..1 << 50).contains(&available), "{available}");
    }

    #[test]
    fn linux_s_available_memory_is_read_in_bytes() {
        let text = "MemTotal:       16000000 kB\nMemFree: 1 kB\nMemAvailable:    8000000 kB\n";
        assert_eq!(available_in(text), Some(8_000_000 << 10));
        assert_eq!(available_in("MemTotal: 1 kB\n"), None);
    }

    #[test]
    fn a_container_s_limit_is_the_least_left_in_its_group_and_those_above() {
        let files = [
            ("/sys/fs/cgroup/a/memory.max", "900\n"),
            ("/sys/fs/cgroup/a/memory.current", "500\n"),
            ("/sys/fs/cgroup/a/b/memory.max", "max\n"),
            ("/sys/fs/cgroup/a/b/memory.current", "100\n"),
            ("/sys/fs/cgroup/memory/memory.limit_in_bytes", "700"),
            ("/sys/fs/cgroup/memory/memory.usage_in_bytes", "900"),
        ];
        let read = |path: &str| {
            let found = files.iter().find(|(name, _)| *name == path);
            found.map(|(_, text)| text.to_string())
        };
        assert_eq!(left_of_groups("0::/a/b\n", &read), Some(400));
        assert_eq!(left_of_groups("0::/\n", &read), None);
        let first = "5:cpu:/x\n4:memory:/docker/x\n";
        assert_eq!(left_of_groups(first, &read), Some(0));
    }
}
