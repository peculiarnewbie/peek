package dev.peek.blood;

import java.io.*;
import java.nio.*;
import java.nio.file.Files;
import java.util.concurrent.*;
import static java.nio.charset.StandardCharsets.UTF_8;

/** One serial queue owns both private files, including close and erasure.
 * Blood supplies hashed directories and offsets, checks the data and owns PC01. */
final class TileStore {
    private static final ExecutorService disk = Executors.newSingleThreadExecutor(r -> new Thread(r,"Peek tiles"));
    private final MainActivity activity;
    private RandomAccessFile pixels, index;
    private long generation;
    TileStore(MainActivity activity) { this.activity = activity; }

    private File machine(byte[] key) throws IOException {
        String name = new String(key,UTF_8);
        if (!name.matches("peek-tiles-[0-9a-f]{64}")) throw new IOException();
        return new File(activity.getNoBackupFilesDir(),name);
    }
    private static void erase(File f) throws IOException {
        if (f.isDirectory() && !Files.isSymbolicLink(f.toPath())) {
            File[] children = f.listFiles();
            if (children == null) throw new IOException();
            for (File child : children) erase(child);
        }
        Files.deleteIfExists(f.toPath());
    }
    private void close() {
        generation = 0;
        try { if (pixels != null) pixels.close(); } catch (IOException ignored) {}
        try { if (index != null) index.close(); } catch (IOException ignored) {}
        pixels = index = null;
    }
    void stop() { disk.execute(this::close); }

    private void open(long id,byte[] key,byte[] epoch) throws IOException {
        close();
        String name = new String(epoch,UTF_8);
        if (!name.matches("[0-9a-f]{64}")) throw new IOException();
        File parent = machine(key), folder = new File(parent,name);
        if (!folder.mkdirs() && !folder.isDirectory()) throw new IOException();
        File[] children = parent.listFiles();
        if (children != null) for (File child : children) if (!child.equals(folder)) erase(child);
        pixels = new RandomAccessFile(new File(folder,"pixels"),"rw");
        index = new RandomAccessFile(new File(folder,"index"),"rw");
        if (index.length() > 12+8192*14) throw new EOFException();
        ByteBuffer info = MainActivity.buffer(16+(int)index.length());
        info.putLong(folder.getUsableSpace()).putLong(pixels.length());
        index.readFully(info.array(),16,info.capacity()-16);
        generation = id;
        activity.event(id,60,info.array());
    }

    void io(int op,long id,byte[] data,byte[] extra) {
        disk.execute(() -> {
            try {
                if (op == 60) { open(id,data,extra); return; }
                if (op == 64) { erase(machine(data)); return; }
                if (generation != id || pixels == null) return;
                if (op == 63) {
                    pixels.getFD().sync();
                    index.seek(0);
                    index.write(data);
                    index.setLength(data.length);
                    index.getFD().sync();
                    activity.event(id,63,null);
                    return;
                }
                ByteBuffer slots = ByteBuffer.wrap(data).order(ByteOrder.LITTLE_ENDIAN);
                byte[] blocks = op == 61 ? extra : new byte[data.length/2 * 16384];
                for (int i=0;slots.hasRemaining();i+=16384) {
                    pixels.seek(16384L * (slots.getShort() & 65535));
                    if (op == 61) pixels.write(blocks,i,16384);
                    else pixels.readFully(blocks,i,16384);
                }
                activity.event(id,op,op == 62 ? blocks : null);
            } catch (IOException | RuntimeException | OutOfMemoryError e) {
                if (op == 64) return;
                close();
                activity.event(id,e instanceof EOFException ? 66 : 65,null);
            }
        });
    }
}
