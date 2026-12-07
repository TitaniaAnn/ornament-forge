FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app.py ornament_forge.py ./
COPY static ./static
ENV FORGE_DATA=/data FORGE_WORKERS=2 MPLBACKEND=Agg
VOLUME /data
EXPOSE 8000
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000"]
