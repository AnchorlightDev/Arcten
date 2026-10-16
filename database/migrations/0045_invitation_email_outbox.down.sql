DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM invitation_email_outbox) THEN
        RAISE EXCEPTION 'Refusing to discard invitation email delivery history';
    END IF;
END $$;

DROP TABLE invitation_email_outbox;
