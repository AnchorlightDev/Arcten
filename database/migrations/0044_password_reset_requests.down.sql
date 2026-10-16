DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM password_reset_requests) THEN
        RAISE EXCEPTION 'Refusing to discard password reset requests and delivery history';
    END IF;
END $$;

DROP TABLE password_reset_requests;
