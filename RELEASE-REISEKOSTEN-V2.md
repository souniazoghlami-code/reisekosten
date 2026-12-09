# LADE.ZEIT Reisekosten V2

## Datenbestand am 9. Dezember 2026

Der verifizierte Export umfasst fünf bestehende Abrechnungen, einen weiteren Belegeintrag aus der Datenbank und 28 Originaldateien aus dem Belegspeicher. Die Sicherung enthält Prüfsummen für Abrechnungsdaten und Dateiinhalte und liegt außerhalb dieses öffentlichen Repositorys.

Sieben Dateien sind anhand der Ausgaben-IDs zugeordnet. Von 21 weiteren Dateien ist eine bytegleich mit einem bereits zugeordneten Beleg. Für die verbleibenden 20 liefert die Texterkennung keine eindeutige Verbindung zu einer gespeicherten Abrechnung. Die Originale bleiben für die manuelle Zuordnung erhalten.

## Bereitstellung im bestehenden Projekt

1. Migrationen zuerst mit synthetischen Konten in einer getrennten Testumgebung prüfen. Supabase-E-Mail-Bestätigung aktivieren und die Funktion `public.reisekosten_before_signup` als „Before User Created“-Hook registrieren. Offizielle Firmenabsender und Weiterleitungs-URLs in Supabase Auth hinterlegen.
2. Offizielle Mitarbeiterliste mit Firmenadressen übernehmen. Sonia und Marvin nutzen gemeinsam „Admin“ mit PIN. Persönliche Mitarbeiterkonten für eigene Reisen haben ausschließlich Mitarbeiterrechte. Den technischen Auth-Nutzer `reisekosten-admin@lade-zeit.de` vor der Freigabe über die Auth-Verwaltung mit bestätigter Adresse und serverseitigen App-Metadaten `{"reisekosten_shared_admin":true}` anlegen. Diese Adresse für den technischen Nutzer reservieren. Als Auth-Passwort den Hexwert von HMAC-SHA-256 über die PIN mit `REISEKOSTEN_ADMIN_PIN_SECRET` als Schlüssel verwenden. Das zufällige Geheimnis und `REISEKOSTEN_SUPABASE_SERVICE_ROLE_KEY` ausschließlich serverseitig in Vercel hinterlegen. Eine neue gemeinsame acht- bis zwölfstellige PIN im freigegebenen Geheimnisspeicher verwalten. Die alte PIN war Teil des Browser-Bundles und muss ersetzt werden. Mitarbeiterkonten können erst Zugriff erhalten, wenn ihre Firmenadresse in der Mitarbeiterliste freigeschaltet und bestätigt ist.
3. Für Auth-E-Mails den bestätigten Firmenversand einrichten. Für den Worker den bestätigten Resend-Absender und API-Schlüssel sowie ein zufälliges Scheduler-Geheimnis als Edge-Function-Secrets hinterlegen. Den Worker mit einem regelmäßigen POST aus Supabase Cron und dem Geheimnis aus Vault aufrufen. In der Testumgebung Login, Passwortzurücksetzung, Versand an beide Empfänger und Wiederholungen prüfen. Der Worker verarbeitet ausschließlich die beim Speichern erzeugten Nachrichten. Versandversuche, die nach acht Versuchen weiterhin fehlschlagen, bleiben in der Warteschlange erkennbar.
4. Eine aktuelle Fortschreibung der Sicherung und ihren Prüfsummenabgleich kurz vor der Umschaltung erstellen. Das Bestandsarchiv mit der Mitarbeiterliste vergleichen und unklare Firmenadressen vor Freigabe prüfen. Vorschau im bestehenden Vercel-Projekt mit einem getrennten Supabase-Testprojekt konfigurieren und die unterstützten Geräteprofile prüfen.
5. Schreibvorgänge über die alte App anhalten, `supabase/reisekosten-cutover.sql` ausführen und die V2 bereitstellen. Das Skript importiert den aktuellen zentralen Bestand und entzieht der anonymen Rolle den Zugriff auf Altdaten und Altbelege. Die separate Admin-Anmeldung mit gemeinsamer PIN prüft der Vercel-Endpunkt serverseitig und begrenzt die Anmeldeversuche. Vercel-Umgebungsvariable `VITE_ADMIN_PIN` aus dem neuen Deployment entfernen. Danach Besitzgrenzen, Abrechnungen, Belege und Monatsabschluss gegen die Produktionsumgebung prüfen.

Die V2 markiert Abrechnungen nach manueller Übergabe. Sie versendet keine Unterlagen an den Steuerberater.

## Verifikation in der Entwicklung

- Der Produktionsbuild von Vite war erfolgreich. Der Excel-Export wird bei Bedarf geladen und erzeugt einen Hinweis zur Größe des separaten Exportpakets.
- Die PostgreSQL-Tests mit synthetischen Konten deckten Altimport, Administratoren, Fremdzugriff, anonyme Zugriffe nach der Umschaltung, Belegeigentum, konkurrierende Schreibvorgänge und die E-Mail-Warteschlange ab.
- Die Browserprüfungen liefen in Chromium mit iPhone-13-, Pixel-7- und Desktop-Profil. Dabei wurden Anmeldung, Mitarbeiterakte bzw. Admin-Suche und auf mobilen Profilen der PDF-Upload einschließlich Uploadfehler, Speicherfehler und Wiederholung getestet. Kamera auf physischen Geräten und Zustellung echter E-Mails erfordern einen Test gegen die konfigurierte Vorschau.
- Die PDF-Datei wurde erneut geöffnet, die XLSX-Zahlen und ZIP-Dateiinhalte wurden eingelesen. Der ZIP-Test prüfte auch den Abbruch mit Meldung, wenn ein referenzierter Beleg fehlt.

## Eingangsbenachrichtigung und Monatsübersicht

- Beim erfolgreichen Einreichen erzeugt die Datenbank eine Eingangsbestätigung für den Mitarbeiter und eine Nachricht an Sonia. Ein Aufruf des Mail-Workers durch Supabase Cron alle fünf Minuten verschickt die Nachrichten, sobald der Firmenabsender eingerichtet ist.
- Für Monatsübersichten `REISEKOSTEN_MONTHLY_START` auf den ersten gewünschten Berichtsmonat im Format `JJJJ-MM` setzen. Der Worker sendet ab dem ersten Tag des Folgemonats je aktivem Mitarbeiter mit bestätigter Firmenadresse eine persönliche Übersicht. Die Abgrenzung erfolgt nach dem zuletzt gespeicherten Einreichungszeitpunkt in der Zeitzone Europe/Berlin. Die Übersicht enthält Reisename, Einreichungsdatum, Status und eingereichte Summe. Auch ein Monat ohne Einreichungen wird ausgewiesen.
- Die Monatsübersicht gibt den Stand zum Zeitpunkt ihrer Erstellung wieder. Sie enthält eine Summe der Einreichungen und übernimmt keine Zahlungsbestätigung. Die gemeinsame Admin-Kennung erhält keine Monatsübersicht.
