# Restore and migration

1. Install Rootdeck on the replacement Ubuntu workstation.
2. Add the same repository destination and supply its password and storage credentials. Keep scheduling disabled while you test the restore.
3. Choose a new directory and run a test restore.

   ```bash
   sudo rootdeck restore vault latest --target /home/rootdeck/restore-check --yes
   ```

4. Review the reconstructed directory tree. A verified restore checks archive contents and the SQLite database. Inspect the restored projects and confirm that the snapshot contains the data you intended to recover.
5. For a live migration, stop the Rootdeck daemon first. Keep a copy of the destination configuration, current database and its sidecar files. Place the staged SQLite copy at `/var/lib/rootdeck/rootdeck.db` with owner `rootdeck:rootdeck` and mode `0600`. Move the destination database's existing WAL and SHM aside while the daemon is stopped. Merge the staged `config.json` into `/etc/rootdeck/config.json`. Copy the project tree back to the original workspace paths. Restore selected transcripts to their original agent directories if the snapshot includes them.
6. Re-enter backup and memory credentials, then start the daemon and run `sudo rootdeck doctor`. Re-authenticate the agents to resume conversations. Re-save backup destinations to recreate their timers.

## Hindsight data

The default embedded PostgreSQL stack supplies a logical `hindsight.sql` dump when a backup can reach the database. Test the dump in a separate PostgreSQL environment matching the Hindsight version and installed extensions. Restore to a new memory instance before changing the workstation's memory service. Hindsight bank exports are also available individually through the dashboard.

Linux installation tests exercise the local restic and SQLite restore. Validate the Hindsight dump and restore against the deployed Hindsight version and provider before relying on it for disaster recovery.
