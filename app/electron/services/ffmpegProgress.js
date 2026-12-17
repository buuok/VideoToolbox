'use strict';
// FFmpeg -progress writes complete records separated by progress=continue/end.
module.exports = function createProgressParser(onProgress) {
    let pending = '', record = {};
    return chunk => {
        pending += chunk.toString();
        let newline;
        while ((newline = pending.indexOf('\n')) >= 0) {
            const line = pending.slice(0, newline).trim(); pending = pending.slice(newline + 1);
            const split = line.indexOf('='); if (split < 0) continue;
            const key = line.slice(0, split), value = line.slice(split + 1);
            record[key] = value;
            if (key !== 'progress') continue;
            // Both out_time_us and the historical out_time_ms use microseconds.
            const microseconds = Number(record.out_time_us ?? record.out_time_ms);
            if (Number.isFinite(microseconds)) {
                try { onProgress({ seconds: Math.max(0, microseconds / 1e6), ended: value === 'end' }); } catch (_) { }
            }
            record = {};
        }
        if (pending.length > 65536) pending = '';
    };
};
